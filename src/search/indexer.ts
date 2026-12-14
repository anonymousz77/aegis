/**
 * Keeps a SearchIndex in step with the files on disk: lists the workspace,
 * re-reads only what changed (size and time first, then content hash), chunks,
 * embeds in batches and applies each file as one step.
 */
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { insideRepository, listFiles } from '../cli/git'
import { chunkDocument, type Chunk } from '../core/search/chunk'
import { blankSecrets } from '../core/search/redact'
import { decodeText, within } from '../runtime/fsutil'
import type { CodeParser } from './parser'
import { PoisonedTextError } from './pool'
import type { SearchIndex } from './searchIndex'

export const MAX_INDEXED_FILE = 1024 * 1024
/** Single changes are written to disk this long after the first one; until then a crash only means reading those files again. */
export const SAVE_AFTER_MS = 5 * 60 * 1000
/** A crash during a long build costs at most this much work. */
const SAVE_STEP_MS = 2 * 60 * 1000
/** Past this length changed paths are not handed to git one by one: Windows allows a command line of 32,767 characters. */
const MAX_PATHS_LENGTH = 8000
/** Texts embedded per round: large enough to fill every worker, small enough to show progress. */
const ROUND = 256

const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.tox', '.mypy_cache'])
/** Generated or machine-written files: they fill result lists and never answer a question. */
const SKIP_FILES =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|go\.sum|cargo\.lock|poetry\.lock|pipfile\.lock|gemfile\.lock|composer\.lock|uv\.lock)$|\.(min\.(js|css)|map|snap|svg|csv|tsv|lock)$/i
/** Likely to hold credentials: never copied into an index. */
const SECRET_FILES = /(^|\/)(\.env(\.[^/]*)?|\.(envrc|npmrc|pypirc|netrc|pgpass|git-credentials|htpasswd)|[^/]*\.(env|pem|key|p12|pfx|jks|keystore))$/i

export interface IndexProgress {
  phase: 'listing' | 'embedding' | 'saving'
  done: number
  total: number
}

export interface IndexSummary {
  files: number
  chunks: number
  updated: number
  removed: number
  skipped: number
  /** True when the chunk limit left files out. */
  limited: boolean
  durationMs: number
}

export interface IndexerOptions {
  root: string
  index: SearchIndex
  parser: CodeParser
  embed: (texts: readonly string[], signal?: AbortSignal) => Promise<Float32Array[]>
  /** Extra filter, e.g. the user's exclude globs. */
  include?: (rel: string) => boolean
  /** Files that would push the index past this many chunks are left out. */
  maxChunks?: number
  /** Time between two saves during a long build. */
  saveStepMs?: number
  /** Told about folders that could not be read. */
  onWarning?: (message: string) => void
}

export function isIndexable(rel: string): boolean {
  return !SKIP_FILES.test(rel) && !SECRET_FILES.test(rel) && !rel.split('/').some((part) => SKIP_DIRS.has(part))
}

/** `a/b/c` -> `a`, `a/b`: the folders a file lies in. */
function* parents(rel: string): Generator<string> {
  for (let at = rel.indexOf('/'); at !== -1; at = rel.indexOf('/', at + 1)) yield rel.slice(0, at)
}

/** Whether a path is one of `paths` or lies in one of them. */
function covered(rel: string, paths: ReadonlySet<string>): boolean {
  if (paths.has(rel)) return true
  for (const p of parents(rel)) if (paths.has(p)) return true
  return false
}

/**
 * Root-relative files worth indexing, optionally only `only`: files, or folders
 * with everything in them. Git decides what is ignored, in the repository the
 * folder belongs to and in every repository inside a folder that has none. When
 * git cannot read a repository its files are left out, because ignored files must
 * not slip into the index; if that is the folder's own repository, this throws.
 */
export async function workspaceFiles(
  root: string,
  only: readonly string[] = [],
  warn: (message: string) => void = () => undefined
): Promise<string[]> {
  const wanted = only.length > 0 ? new Set(only) : null
  let files: string[]
  if (await insideRepository(root)) {
    files = await listFiles(root, only) // relative to `root`, and limited to it
  } else {
    files = []
    const ancestors = wanted && new Set(only.flatMap((rel) => [...parents(rel)]))
    const repositories: string[] = []
    const walk = (dir: string): void => {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true })
      } catch (err) {
        if (dir === '') throw err
        return warn(`${dir} is not indexed: ${(err as Error).message}`)
      }
      if (dir !== '' && entries.some((e) => e.name === '.git')) return void repositories.push(dir)
      for (const e of entries) {
        const child = dir ? `${dir}/${e.name}` : e.name
        if (wanted && ancestors && !ancestors.has(child) && !covered(child, wanted)) continue
        if (e.isDirectory() && !SKIP_DIRS.has(e.name)) walk(child)
        else if (e.isFile()) files.push(child)
      }
    }
    walk('')
    for (const repo of repositories) {
      const inside = only.filter((rel) => rel.startsWith(`${repo}/`)).map((rel) => rel.slice(repo.length + 1))
      try {
        const at = path.join(root, repo)
        if (!(await insideRepository(at))) throw new Error('git cannot read this repository')
        const listed = await listFiles(at, wanted && !covered(repo, wanted) ? inside : [])
        for (const f of listed) files.push(`${repo}/${f}`)
      } catch (err) {
        warn(`${repo} is not indexed: ${(err as Error).message}`)
      }
    }
  }
  return files.filter((f) => isIndexable(f) && (!wanted || covered(f, wanted))).sort()
}

interface Pending {
  rel: string
  hash: string
  size: number
  mtimeMs: number
  chunks: Chunk[]
  documents: string[]
}

export class Indexer {
  /** Runs one at a time: updates from the file watcher wait for a running build. */
  private tail: Promise<unknown> = Promise.resolve()
  private saveTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly o: IndexerOptions) {}

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work)
    this.tail = run.catch(() => undefined)
    return run
  }

  /** Resolves when nothing is being indexed, saved or tidied up. */
  async idle(): Promise<void> {
    for (let seen: unknown; seen !== this.tail; ) {
      seen = this.tail
      await this.tail
    }
  }

  /** Brings the whole index up to date. */
  build(onProgress: (p: IndexProgress) => void = () => undefined, signal?: AbortSignal): Promise<IndexSummary> {
    const built = this.serial(async () => {
      onProgress({ phase: 'listing', done: 0, total: 0 })
      const summary = await this.synchronise(await this.list(), () => true, onProgress, signal)
      this.save()
      return summary
    })
    this.tidyUp()
    return built
  }

  private async list(only: readonly string[] = []): Promise<Set<string>> {
    const files = await workspaceFiles(this.o.root, only, this.o.onWarning)
    return new Set(this.o.include ? files.filter(this.o.include) : files)
  }

  /** Makes the index hold exactly `present` among the files that `concerned` selects. */
  private async synchronise(
    present: ReadonlySet<string>,
    concerned: (rel: string) => boolean,
    onProgress: (p: IndexProgress) => void = () => undefined,
    signal?: AbortSignal
  ): Promise<IndexSummary> {
    let removed = 0
    for (const rel of this.o.index.filePaths()) if (concerned(rel) && !present.has(rel) && this.o.index.removeFile(rel)) removed++
    return { ...(await this.apply([...present], onProgress, signal)), removed }
  }

  private save(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    if (this.o.index.needsSave) this.o.index.save()
  }

  /** Writing the index takes half a second and 250 MB for a large one, so changes are collected first. */
  private saveLater(): void {
    if (!this.o.index.needsSave) return
    this.saveTimer ??= setTimeout(() => void this.serial(async () => this.save()), SAVE_AFTER_MS)
    this.saveTimer.unref?.()
  }

  /** Afterwards, when nobody waits for it: drops the traces of removed chunks if there are many. */
  private tidyUp(): void {
    void this.serial(async () => {
      if (this.o.index.wantsCompaction) await this.o.index.compact(() => new Promise((r) => setImmediate(r)))
      this.saveLater()
    }).catch((err: unknown) => this.o.onWarning?.(`could not tidy up the search index: ${(err as Error).message}`))
  }

  /** Forgets every file, so the next build starts from nothing. */
  clear(): Promise<void> {
    return this.serial(async () => {
      this.o.index.clear()
    })
  }

  /**
   * Re-indexes what changed, was created or was deleted. The watcher may report a
   * folder only, for everything in it. Many changes at once, or changed ignore
   * rules, are cheaper and safer to handle by looking at every file's time and size.
   */
  update(changed: readonly string[]): Promise<IndexSummary> {
    const updated = this.serial(async () => {
      const everything =
        changed.reduce((n, f) => n + f.length + 1, 0) > MAX_PATHS_LENGTH || changed.some((f) => path.posix.basename(f) === '.gitignore')
      if (everything) return this.synchronise(await this.list(), () => true)
      const paths = new Set(changed)
      const existing = changed.filter((f) => fs.existsSync(path.join(this.o.root, f)))
      // The same gate as a full build: deleted, ignored and excluded files leave the index.
      return this.synchronise(existing.length > 0 ? await this.list(existing) : new Set(), (rel) => covered(rel, paths))
    })
    this.tidyUp()
    return updated
  }

  private async apply(files: readonly string[], onProgress: (p: IndexProgress) => void, signal?: AbortSignal): Promise<IndexSummary> {
    const started = performance.now()
    const { index } = this.o
    let updated = 0
    let skipped = 0
    let pending: Pending[] = []
    let waiting = 0
    /** By how much the waiting files change the size of the index: their old chunks go. */
    let growth = 0
    /** The round the workers are busy with; its files are not in the index yet. */
    let embedding: Array<{ file: Pending; vectors: Promise<Float32Array[]> }> = []
    let embeddingGrowth = 0
    let limited = false
    let savedAt = started
    const maxChunks = this.o.maxChunks ?? Infinity

    /** Takes files older than `before` out of the index, the oldest first, until `excess` chunks are gone; none if that is not enough. */
    const makeRoom = (excess: number, before: number, self?: string): boolean => {
      if (excess <= 0) return true
      const busy = new Set([self, ...[...pending, ...embedding.map((e) => e.file)].map((f) => f.rel)])
      const older = index
        .filePaths()
        .map((rel) => ({ rel, at: index.file(rel)?.mtimeMs ?? 0, chunks: index.file(rel)?.chunks.length ?? 0 }))
        .filter((f) => f.at < before && f.chunks > 0 && !busy.has(f.rel))
        .sort((a, b) => a.at - b.at)
      if (older.reduce((n, f) => n + f.chunks, 0) < excess) return false
      for (let i = 0; excess > 0; i++) {
        index.removeFile(older[i].rel)
        excess -= older[i].chunks
      }
      limited = true
      return true
    }
    // The limit may have been lowered since the index was written.
    makeRoom(index.chunkCount - maxChunks, Infinity)

    const store = async (round: typeof embedding): Promise<void> => {
      for (const { file, vectors } of round) {
        let all: Float32Array[]
        try {
          all = await vectors
        } catch (err) {
          if (signal?.aborted) continue // the files that were finished in time are kept
          if (!(err instanceof PoisonedTextError)) throw err
          // One file must not keep all others out of the index. But is it the file? A harmless text shows
          // whether the runtime works at all; if it does not, this throws and no file takes the blame.
          await this.o.embed(['probe'], signal)
          // Remembered without chunks, so that it is tried again only when it has changed.
          index.setFile(file.rel, file, [], [], [])
          skipped++
          this.o.onWarning?.(`${file.rel} was left out of the search index: ${err.message}`)
          continue
        }
        index.setFile(file.rel, file, file.chunks, file.documents, all)
        updated++
      }
      if (performance.now() - savedAt < (this.o.saveStepMs ?? SAVE_STEP_MS)) return
      try {
        this.save()
      } catch (err) {
        // This save only limits what a crash would cost; the one at the end has to work.
        this.o.onWarning?.(`the search index could not be saved yet: ${(err as Error).message}`)
      }
      savedAt = performance.now()
    }
    /**
     * Hands the collected files to the workers, then stores the round before. Reading,
     * chunking and inserting keep this thread about as busy as embedding keeps the
     * workers, so the two run side by side instead of in turns.
     */
    const flush = async (): Promise<void> => {
      const before = embedding
      embedding = pending.map((file) => {
        const vectors = this.o.embed(file.documents, signal)
        vectors.catch(() => undefined) // reported when the file is stored
        return { file, vectors }
      })
      embeddingGrowth = growth
      pending = []
      waiting = 0
      growth = 0
      await store(before)
    }

    let done = 0
    for (const rel of this.newestFirst(files)) {
      if (signal?.aborted) break
      const p = await this.prepare(rel)
      if (p === 'skipped') skipped++
      else if (p !== 'unchanged') {
        const more = p.chunks.length - (index.file(rel)?.chunks.length ?? 0)
        if (!makeRoom(index.chunkCount + embeddingGrowth + growth + more - maxChunks, p.mtimeMs, rel)) {
          index.removeFile(rel)
          limited = true
          skipped++
        } else {
          pending.push(p)
          waiting += p.chunks.length
          growth += more
          if (waiting >= ROUND) await flush()
        }
      }
      done++
      if (done % 20 === 0 || done === files.length) onProgress({ phase: 'embedding', done, total: files.length })
    }
    if (pending.length > 0 && !signal?.aborted) await flush()
    await store(embedding)
    // A cancelled build keeps what it finished; the next one continues from there.
    onProgress({ phase: 'saving', done, total: files.length })
    return {
      files: index.fileCount,
      chunks: index.chunkCount,
      updated,
      removed: 0,
      skipped,
      limited,
      durationMs: performance.now() - started,
    }
  }

  /** What someone worked on last can be searched first, and is in the index when that is full. */
  private newestFirst(files: readonly string[]): string[] {
    const changed = (rel: string): number => {
      try {
        return fs.lstatSync(path.join(this.o.root, rel)).mtimeMs
      } catch {
        return 0 // `prepare` deals with it
      }
    }
    return files
      .map((rel) => ({ rel, at: changed(rel) }))
      .sort((a, b) => b.at - a.at)
      .map((f) => f.rel)
  }

  private async prepare(rel: string): Promise<Pending | 'unchanged' | 'skipped'> {
    const { index, root, parser } = this.o
    const full = path.join(root, rel)
    const known = index.file(rel)
    let bytes: Buffer
    let st: fs.Stats
    try {
      st = fs.lstatSync(full)
      if (!st.isFile() || st.size > MAX_INDEXED_FILE || !within(fs.realpathSync(full), fs.realpathSync(root))) {
        index.removeFile(rel)
        return 'skipped'
      }
      if (known && known.size === st.size && known.mtimeMs === st.mtimeMs) return 'unchanged'
      bytes = fs.readFileSync(full)
    } catch {
      index.removeFile(rel)
      return 'skipped'
    }
    const hash = createHash('sha1').update(bytes).digest('hex')
    if (known?.hash === hash) {
      index.touch(rel, st.mtimeMs)
      return 'unchanged'
    }
    const text = decodeText(bytes, MAX_INDEXED_FILE)
    if (text === null) {
      index.removeFile(rel)
      return 'skipped'
    }
    const chunks = await parser.chunk(rel, blankSecrets(text, rel))
    return { rel, hash, size: st.size, mtimeMs: st.mtimeMs, chunks, documents: chunks.map((c) => chunkDocument(rel, c)) }
  }
}


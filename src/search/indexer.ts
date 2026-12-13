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
import type { SearchIndex } from './searchIndex'

export const MAX_INDEXED_FILE = 1024 * 1024
/** Texts embedded per round: large enough to fill every worker, small enough to show progress. */
const ROUND = 256

const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.tox', '.mypy_cache'])
/** Generated or machine-written files: they fill result lists and never answer a question. */
const SKIP_FILES =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|go\.sum|cargo\.lock|poetry\.lock|pipfile\.lock|gemfile\.lock|composer\.lock|uv\.lock)$|\.(min\.(js|css)|map|snap|svg|csv|tsv|lock)$/i
/** Likely to hold credentials: never copied into an index. */
const SECRET_FILES = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|p12|pfx|jks|keystore))$/i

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
}


export function isIndexable(rel: string): boolean {
  return !SKIP_FILES.test(rel) && !SECRET_FILES.test(rel) && !rel.split('/').some((part) => SKIP_DIRS.has(part))
}

/**
 * Root-relative files worth indexing, optionally only those among `only`.
 * Inside a repository git decides what is ignored; when git cannot read that
 * repository this throws, because ignored files must not slip into the index.
 */
export async function workspaceFiles(root: string, only: readonly string[] = []): Promise<string[]> {
  let files: string[]
  if (await insideRepository(root)) {
    files = await listFiles(root, only) // relative to `root`, and limited to it
  } else {
    files = []
    const walk = (rel: string): void => {
      for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const child = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory() && !SKIP_DIRS.has(e.name)) walk(child)
        else if (e.isFile()) files.push(child)
      }
    }
    walk('')
  }
  const wanted = only.length > 0 ? new Set(only) : null
  return files.filter((f) => isIndexable(f) && (!wanted || wanted.has(f))).sort()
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

  constructor(private readonly o: IndexerOptions) {}

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work)
    this.tail = run.catch(() => undefined)
    return run
  }

  /** Brings the whole index up to date. */
  build(onProgress: (p: IndexProgress) => void = () => undefined, signal?: AbortSignal): Promise<IndexSummary> {
    return this.serial(async () => {
      onProgress({ phase: 'listing', done: 0, total: 0 })
      const include = this.o.include ?? ((): boolean => true)
      const present = new Set((await workspaceFiles(this.o.root)).filter(include))
      let removed = 0
      for (const rel of this.o.index.filePaths()) if (!present.has(rel) && this.o.index.removeFile(rel)) removed++
      return { ...(await this.apply([...present], onProgress, signal)), removed }
    })
  }

  /** Forgets every file, so the next build starts from nothing. */
  clear(): Promise<void> {
    return this.serial(async () => {
      for (const rel of this.o.index.filePaths()) this.o.index.removeFile(rel)
    })
  }

  /** Re-indexes single files after a change, creation or deletion. */
  update(files: readonly string[]): Promise<IndexSummary> {
    return this.serial(async () => {
      const include = this.o.include ?? ((): boolean => true)
      const existing = files.filter((f) => fs.existsSync(path.join(this.o.root, f)))
      // The same gate as a full build: deleted, ignored and excluded files leave the index.
      const allowed = new Set(existing.length > 0 ? (await workspaceFiles(this.o.root, existing)).filter(include) : [])
      let removed = 0
      for (const rel of files) if (!allowed.has(rel) && this.o.index.removeFile(rel)) removed++
      return { ...(await this.apply([...allowed], () => undefined)), removed }
    })
  }

  private async apply(files: readonly string[], onProgress: (p: IndexProgress) => void, signal?: AbortSignal): Promise<IndexSummary> {
    const started = performance.now()
    const { index } = this.o
    let updated = 0
    let skipped = 0
    let pending: Pending[] = []
    let waiting = 0
    /** The round the workers are busy with; its files are not in the index yet. */
    let embedding: Array<{ file: Pending; vectors: Promise<Float32Array[]> }> = []
    let embeddingChunks = 0
    let limited = false
    const maxChunks = this.o.maxChunks ?? Infinity

    const store = async (round: typeof embedding): Promise<void> => {
      for (const { file, vectors } of round) {
        let all: Float32Array[]
        try {
          all = await vectors
        } catch (err) {
          if (signal?.aborted) continue // the files that were finished in time are kept
          throw err
        }
        index.setFile(file.rel, file, file.chunks, file.documents, all)
        updated++
      }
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
      embeddingChunks = waiting
      pending = []
      waiting = 0
      await store(before)
    }

    let done = 0
    for (const rel of files) {
      if (signal?.aborted) break
      const p = await this.prepare(rel)
      if (p === 'skipped') skipped++
      else if (p !== 'unchanged' && index.chunkCount + embeddingChunks + waiting + p.chunks.length > maxChunks) {
        index.removeFile(rel)
        limited = true
        skipped++
      } else if (p !== 'unchanged') {
        pending.push(p)
        waiting += p.chunks.length
        if (waiting >= ROUND) await flush()
      }
      done++
      if (done % 20 === 0 || done === files.length) onProgress({ phase: 'embedding', done, total: files.length })
    }
    if (pending.length > 0 && !signal?.aborted) await flush()
    await store(embedding)
    // A cancelled build keeps what it finished; the next one continues from there.
    onProgress({ phase: 'saving', done, total: files.length })
    if (index.needsSave) index.save()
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


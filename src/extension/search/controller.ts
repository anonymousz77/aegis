/**
 * Runs semantic search for the open workspace: checks the model, starts one
 * search service per folder, keeps the indexes current and merges results.
 * Nothing starts until the search view is opened (activation stays cheap).
 */
import { createHash } from 'node:crypto'
import * as os from 'node:os'
import * as path from 'node:path'
import type { SearchMode } from '../../search/searchIndex'
import type { PreviewedHit, SearchWorkerData } from '../../workers/search.worker'
import type { ViewState } from './protocol'
import { SearchService, type SearchServiceOptions, type SearchState } from './service'

export interface Folder {
  name: string
  path: string
}

export interface FolderHit extends PreviewedHit {
  folder: Folder
}

export interface SearchSettings {
  enabled: boolean
  exclude: string[]
  maxChunks: number
}

export interface SearchDeps {
  folders: () => readonly Folder[]
  settings: () => SearchSettings
  /** Listing files runs git, and git obeys the repository's own settings: only in folders the user trusts. */
  trusted: () => boolean
  model: {
    id: string
    dim: number
    paths: { onnxPath: string; tokenizerJsonPath: string; tokenizerConfigPath: string }
    megabytes: string
    host: string
    check: () => Promise<'verified' | 'missing' | 'corrupt'>
    /** Asks the user, downloads and verifies; false when declined or failed. */
    download: () => Promise<boolean>
  }
  /** Per-workspace storage of the editor; undefined when no workspace is open. */
  storageDir: string | undefined
  files: { searchWorker: string; embedWorker: string; wasmDir: string }
  log: SearchServiceOptions['log']
  /** Calls back with root-relative paths of changed files. */
  watch: (folder: Folder, changed: (rel: string) => void) => { dispose(): void }
  createService?: (o: SearchServiceOptions) => SearchService
}

interface Running {
  folder: Folder
  service: SearchService
  watcher: { dispose(): void }
}

/** Embedding threads for the whole workspace: leave a core for the editor. */
export const poolSize = (cpus: number, folders: number): number =>
  Math.max(1, Math.floor(Math.min(4, cpus - 1) / Math.max(1, folders)))

export class SearchController {
  private running: Running[] = []
  /** Starting and stopping happen one after the other: two services must never write the same index. */
  private queue: Promise<unknown> = Promise.resolve()
  private opening: Promise<void> | null = null
  private restarting: Promise<void> | null = null
  private current: ViewState = { kind: 'starting' }
  private readonly listeners = new Set<(s: ViewState) => void>()
  private disposed = false

  constructor(private readonly deps: SearchDeps) {}

  get state(): ViewState {
    return this.current
  }

  onDidChangeState(f: (s: ViewState) => void): { dispose(): void } {
    this.listeners.add(f)
    return { dispose: () => void this.listeners.delete(f) }
  }

  private set(s: ViewState): void {
    this.current = s
    for (const f of this.listeners) f(s)
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.queue.then(work)
    this.queue = run.catch(() => undefined)
    return run
  }

  /** Makes search available; safe to call any number of times. */
  open(): Promise<void> {
    if (this.running.length > 0 || this.disposed) return Promise.resolve()
    this.opening ??= this.enqueue(() => this.start()).finally(() => (this.opening = null))
    return this.opening
  }

  private async start(): Promise<void> {
    if (this.running.length > 0 || this.disposed) return
    const { model, storageDir } = this.deps
    const settings = this.deps.settings()
    const folders = this.deps.folders()
    if (!settings.enabled) return this.set({ kind: 'disabled' })
    if (folders.length === 0 || !storageDir) return this.set({ kind: 'noFolder' })
    if (!this.deps.trusted()) return this.set({ kind: 'untrusted' })
    this.set({ kind: 'starting' })
    const state = await model.check()
    if (this.disposed) return
    if (state !== 'verified') {
      return this.set({ kind: 'setup', megabytes: model.megabytes, host: model.host, damaged: state === 'corrupt' })
    }
    this.running = folders.map((folder) => this.launch(folder, settings, folders.length, storageDir))
    for (const r of this.running) void this.build(r)
  }

  private launch(folder: Folder, settings: SearchSettings, folders: number, storageDir: string): Running {
    const { model, files, log } = this.deps
    const workerData: SearchWorkerData = {
      root: folder.path,
      indexDir: path.join(storageDir, 'search', createHash('sha1').update(folder.path).digest('hex').slice(0, 16)),
      modelId: model.id,
      dim: model.dim,
      wasmDir: files.wasmDir,
      embedWorkerFile: files.embedWorker,
      embed: model.paths,
      poolSize: poolSize(os.cpus().length, folders),
      exclude: settings.exclude,
      maxChunks: settings.maxChunks,
    }
    const create = this.deps.createService ?? ((o: SearchServiceOptions): SearchService => new SearchService(o))
    const service = create({ workerFile: files.searchWorker, workerData, log })
    service.onDidChangeState(() => this.publish())
    return { folder, service, watcher: this.deps.watch(folder, (rel) => service.fileChanged(rel)) }
  }

  private async build(r: Running, fresh = false): Promise<void> {
    try {
      await r.service.build(fresh)
    } catch (err) {
      if (!this.disposed) this.deps.log.warn(`indexing ${r.folder.name} failed: ${(err as Error).message}`)
    }
  }

  /** One state for all folders: the first failure, else combined progress, else totals. */
  private publish(): void {
    const states: SearchState[] = this.running.map((r) => r.service.state)
    if (states.length === 0) return
    const failed = states.find((s) => s.kind === 'failed')
    if (failed?.kind === 'failed') return this.set({ kind: 'failed', reason: failed.reason })
    const indexing = states.filter((s) => s.kind === 'indexing')
    if (indexing.length > 0) {
      const sum = (f: (p: { done: number; total: number }) => number): number =>
        indexing.reduce((n, s) => n + (s.kind === 'indexing' ? f(s.progress) : 0), 0)
      return this.set({ kind: 'indexing', done: sum((p) => p.done), total: sum((p) => p.total) })
    }
    if (states.some((s) => s.kind !== 'ready')) return this.set({ kind: 'starting' })
    this.set({
      kind: 'ready',
      files: states.reduce((n, s) => n + (s.kind === 'ready' ? s.files : 0), 0),
      limited: states.some((s) => s.kind === 'ready' && s.limited === true),
    })
  }

  async search(query: string, limit = 20, mode: SearchMode = 'hybrid'): Promise<FolderHit[]> {
    await this.open()
    const replies = await Promise.all(
      this.running.map(async (r) => (await r.service.search(query, limit, mode)).hits.map((h): FolderHit => ({ ...h, folder: r.folder })))
    )
    // Rank-fusion scores depend only on ranks, so folders can be merged by score.
    return replies
      .flat()
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
  }

  async download(): Promise<void> {
    if (this.current.kind === 'downloading') return
    const before = this.current
    this.set({ kind: 'downloading' })
    if (await this.deps.model.download()) return this.open()
    this.set(before)
  }

  cancelBuild(): void {
    for (const r of this.running) r.service.cancelBuild()
  }

  /** Throws away the stored indexes and builds them again. */
  async rebuild(): Promise<void> {
    await this.open()
    await Promise.all(this.running.map((r) => this.build(r, true)))
  }

  /** Starts over after a failure, a settings change or a change of folders. */
  restart(): Promise<void> {
    // One that has not begun yet will read the newest settings as well.
    this.restarting ??= this.enqueue(async () => {
      this.restarting = null
      await this.stop()
      await this.start()
    })
    return this.restarting
  }

  /** True once the user has opened search in this session. */
  get active(): boolean {
    return this.running.length > 0
  }

  private async stop(): Promise<void> {
    const running = this.running
    this.running = []
    for (const r of running) r.watcher.dispose()
    await Promise.all(running.map((r) => r.service.dispose()))
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.listeners.clear()
    await this.enqueue(() => this.stop())
  }
}

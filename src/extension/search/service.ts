/**
 * Host side of semantic search: starts the search worker for a workspace
 * folder, matches replies to requests, collects file changes into batches and
 * publishes one state for the status bar and the search view.
 */
import { Worker } from 'node:worker_threads'
import type { IndexProgress, IndexSummary } from '../../search/indexer'
import type { SearchMode } from '../../search/searchIndex'
import type { SearchReply, SearchRequest, SearchResponse, SearchWorkerData } from '../../workers/search.worker'

export type SearchState =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'indexing'; progress: IndexProgress }
  | { kind: 'ready'; files: number; chunks: number }
  | { kind: 'failed'; reason: string }

/** The part of a worker thread this service uses. */
export interface WorkerPort {
  postMessage(m: SearchRequest): void
  on(event: 'message', f: (m: SearchResponse) => void): unknown
  on(event: 'error', f: (err: Error) => void): unknown
  on(event: 'exit', f: (code: number) => void): unknown
  terminate(): Promise<unknown>
}

export interface SearchServiceOptions {
  workerFile: string
  workerData: SearchWorkerData
  log: { info(m: string): void; warn(m: string): void }
  /** Changes arriving within this time are applied together. */
  debounceMs?: number
  createWorker?: (file: string, data: SearchWorkerData) => WorkerPort
}

interface Waiting {
  resolve: (r: IndexSummary | SearchReply | null) => void
  reject: (err: Error) => void
}

const CLOSE_TIMEOUT_MS = 5000

export class SearchService {
  private worker: WorkerPort | null = null
  private started: Promise<void> | null = null
  private readonly waiting = new Map<number, Waiting>()
  private nextId = 1
  private readonly changed = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private closing = false
  private current: SearchState = { kind: 'idle' }
  private readonly listeners = new Set<(s: SearchState) => void>()

  constructor(private readonly o: SearchServiceOptions) {}

  get state(): SearchState {
    return this.current
  }

  onDidChangeState(f: (s: SearchState) => void): { dispose(): void } {
    this.listeners.add(f)
    return { dispose: () => void this.listeners.delete(f) }
  }

  private set(s: SearchState): void {
    this.current = s
    for (const f of this.listeners) f(s)
  }

  /** Starts the worker once; a later call after a failure tries again. */
  start(): Promise<void> {
    this.started ??= new Promise<void>((resolve, reject) => {
      this.set({ kind: 'starting' })
      const create = this.o.createWorker ?? ((file, data): WorkerPort => new Worker(file, { workerData: data }))
      const worker = (this.worker = create(this.o.workerFile, this.o.workerData))
      const fail = (reason: string): void => {
        if (this.worker !== worker) return
        this.worker = null
        this.started = null
        const err = new Error(reason)
        for (const w of this.waiting.values()) w.reject(err)
        this.waiting.clear()
        if (!this.closing) {
          this.o.log.warn(`search stopped: ${reason}`)
          this.set({ kind: 'failed', reason })
        }
        reject(err)
      }
      worker.on('message', (m) => {
        switch (m.type) {
          case 'ready':
            if (m.reason) this.o.log.warn(`the stored search index is not usable and will be rebuilt: ${m.reason}`)
            this.set({ kind: 'ready', files: m.files, chunks: m.chunks })
            resolve()
            break
          case 'progress':
            this.set({ kind: 'indexing', progress: m.progress })
            break
          case 'warning':
            this.o.log.warn(m.message)
            break
          case 'done':
            this.waiting.get(m.id)?.resolve(m.result)
            this.waiting.delete(m.id)
            break
          case 'failed':
            this.waiting.get(m.id)?.reject(new Error(m.message))
            this.waiting.delete(m.id)
            break
          case 'fatal':
            void worker.terminate()
            fail(m.message)
        }
      })
      worker.on('error', (err) => fail(err.message))
      worker.on('exit', (code) => fail(`the search worker ended with code ${code}`))
    })
    return this.started
  }

  private async request<T extends IndexSummary | SearchReply | null>(make: (id: number) => SearchRequest): Promise<T> {
    await this.start()
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++
      this.waiting.set(id, { resolve: resolve as Waiting['resolve'], reject })
      this.worker?.postMessage(make(id))
    })
  }

  /** Indexes everything that changed since the last build. */
  async build(): Promise<IndexSummary> {
    try {
      const r = await this.request<IndexSummary>((id) => ({ type: 'build', id }))
      this.o.log.info(
        `search index: ${r.files} files, ${r.chunks} chunks (${r.updated} updated, ${r.removed} removed) in ${(r.durationMs / 1000).toFixed(1)} s`
      )
      this.set({ kind: 'ready', files: r.files, chunks: r.chunks })
      return r
    } catch (err) {
      if (this.current.kind === 'indexing') this.set({ kind: 'failed', reason: (err as Error).message })
      throw err
    }
  }

  cancelBuild(): void {
    this.worker?.postMessage({ type: 'cancel' })
  }

  search(query: string, limit = 20, mode: SearchMode = 'hybrid'): Promise<SearchReply> {
    return this.request<SearchReply>((id) => ({ type: 'search', id, query, limit, mode }))
  }

  /** Called by the file watcher with root-relative paths. Ignored until the index exists. */
  fileChanged(rel: string): void {
    if (!this.worker) return
    this.changed.add(rel)
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.flushChanges(), this.o.debounceMs ?? 1500)
  }

  private async flushChanges(): Promise<void> {
    this.timer = null
    const files = [...this.changed]
    this.changed.clear()
    try {
      const r = await this.request<IndexSummary>((id) => ({ type: 'update', id, files }))
      if (this.current.kind === 'ready') this.set({ kind: 'ready', files: r.files, chunks: r.chunks })
    } catch (err) {
      this.o.log.warn(`could not update the search index: ${(err as Error).message}`)
    }
  }

  /** Lets the worker save its index, then stops it. */
  async dispose(): Promise<void> {
    this.closing = true
    if (this.timer) clearTimeout(this.timer)
    const { worker } = this
    if (!worker) return
    const saved = this.request<null>((id) => ({ type: 'close', id })).catch(() => null)
    await Promise.race([saved, new Promise((r) => setTimeout(r, CLOSE_TIMEOUT_MS).unref())])
    await worker.terminate()
    this.listeners.clear()
  }
}

/**
 * Turns a glob from `files.exclude` / `aegis.search.exclude` into a regular
 * expression over root-relative paths. Supports `**`, `*`, `?` and `{a,b}`; a
 * match on a folder excludes everything below it.
 */
export function globToRegExp(glob: string): string {
  let out = ''
  let group = 0
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      i++
      if (glob[i + 1] === '/') {
        i++
        out += '(?:[^/]+/)*'
      } else out += '.*'
    } else if (c === '*') out += '[^/]*'
    else if (c === '?') out += '[^/]'
    else if (c === '{') {
      group++
      out += '(?:'
    } else if (c === '}' && group > 0) {
      group--
      out += ')'
    } else if (c === ',' && group > 0) out += '|'
    else out += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&')
  }
  return `^${out}${')'.repeat(group)}(?:/|$)`
}

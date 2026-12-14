/**
 * Pool of embedding workers (ADR-0013). Texts are handed to idle workers in
 * small batches and returned in input order. A crashed worker is replaced and its batch retried once; then the
 * whole request is given up. Too many crashes without any result in between stop the pool instead of looping.
 */
import { Worker } from 'node:worker_threads'
import type { WorkerRequest, WorkerResponse, WorkerStartupData } from '../workers/inference.worker'

export interface PoolOptions {
  workerFile: string
  workerData: WorkerStartupData
  size: number
  batchSize?: number
  /** Requests in a row that stopped a worker, without one finished batch, before the pool gives up. */
  maxCrashes?: number
  onWarning?: (message: string) => void
}

/** These texts stopped two workers in a row; the pool itself goes on. */
export class PoisonedTextError extends Error {}

/** The batches of one `embed` call. */
interface Request {
  /** Its batches run on several workers at once and may stop them all; that counts as one crash. */
  crashed: boolean
  failed: Error | null
}

interface Job {
  request: Request
  texts: string[]
  attempts: number
  signal?: AbortSignal
  resolve: (r: { vectors: Float32Array; dim: number }) => void
  reject: (err: Error) => void
}

interface Slot {
  worker: Worker
  ready: boolean
  job: Job | null
}

/** Texts per message. A typed query waits for at most one batch, so it stays small. */
const BATCH = 8
const MAX_ATTEMPTS = 2
/** Several files in a row may stop their workers; a broken runtime fails every time. */
const MAX_CRASHES = 8

export class EmbedPool {
  private readonly slots = new Set<Slot>()
  private readonly queue: Job[] = []
  private crashes = 0
  private failure: Error | null = null
  private closed = false
  private nextId = 1
  private texts = 0
  private slow = false
  private _backend: 'native' | 'wasm' | 'fake' | null = null

  constructor(private readonly options: PoolOptions) {
    for (let i = 0; i < Math.max(1, options.size); i++) this.spawn()
  }

  /** Texts embedded so far, for throughput display. */
  get embedded(): number {
    return this.texts
  }

  /** What the workers compute with, once one of them has started. */
  get backend(): string | null {
    return this._backend
  }

  /** `urgent` texts (a typed query) go before everything that is waiting. */
  async embed(texts: readonly string[], signal?: AbortSignal, urgent = false): Promise<Float32Array[]> {
    if (texts.length === 0) return []
    const size = this.options.batchSize ?? BATCH
    const request: Request = { crashed: false, failed: null }
    const batches: Promise<Float32Array[]>[] = []
    for (let i = 0; i < texts.length; i += size) {
      const part = texts.slice(i, i + size)
      batches.push(
        this.run(request, part, signal, urgent).then(({ vectors, dim }) => part.map((_, r) => vectors.slice(r * dim, (r + 1) * dim)))
      )
    }
    return (await Promise.all(batches)).flat()
  }

  private run(request: Request, texts: string[], signal: AbortSignal | undefined, urgent: boolean): Promise<{ vectors: Float32Array; dim: number }> {
    return new Promise((resolve, reject) => {
      const error = this.failure ?? (this.closed ? new Error('the embedding pool is closed') : null)
      if (error) return reject(error)
      this.queue[urgent ? 'unshift' : 'push']({ request, texts, attempts: 0, signal, resolve, reject })
      this.dispatch()
    })
  }

  private dispatch(): void {
    for (const slot of this.slots) {
      if (!slot.ready || slot.job) continue
      let job = this.queue.shift()
      while (job && (job.signal?.aborted || job.request.failed)) {
        job.reject(job.request.failed ?? new Error('embedding cancelled'))
        job = this.queue.shift()
      }
      if (!job) return
      job.attempts++
      slot.job = job
      slot.worker.postMessage({ type: 'embedBatch', id: this.nextId++, texts: job.texts } satisfies WorkerRequest)
    }
  }

  private spawn(): void {
    const slot: Slot = {
      worker: new Worker(this.options.workerFile, { workerData: this.options.workerData }),
      ready: false,
      job: null,
    }
    this.slots.add(slot)
    let problem = ''
    slot.worker.on('message', (msg: WorkerResponse) => {
      if (msg.type === 'ready') {
        slot.ready = true
        this._backend = msg.backend
        if (msg.backend === 'wasm' && !this.slow) {
          this.slow = true
          this.options.onWarning?.('no native ONNX Runtime on this machine: indexing uses WebAssembly and takes longer')
        }
      } else if (msg.type === 'embedBatchResult') {
        this.crashes = 0
        this.texts += slot.job?.texts.length ?? 0
        slot.job?.resolve({ vectors: msg.vectors, dim: msg.dim })
        slot.job = null
      } else if (msg.id === 'startup') {
        problem = msg.message
        return
      } else {
        slot.job?.reject(new Error(msg.message))
        slot.job = null
      }
      this.dispatch()
    })
    slot.worker.on('error', (err) => (problem ||= err.message))
    slot.worker.on('exit', (code) => this.onExit(slot, problem || `exit code ${code}`))
  }

  private onExit(slot: Slot, why: string): void {
    this.slots.delete(slot)
    if (this.closed || this.failure) return
    const { job } = slot
    if (!job?.request.crashed) this.crashes++
    if (job) {
      job.request.crashed = true
      if (job.attempts < MAX_ATTEMPTS) this.queue.unshift(job)
      else job.reject((job.request.failed = new PoisonedTextError(`embedding failed twice: ${why}`)))
    }
    if (!slot.ready || this.crashes > (this.options.maxCrashes ?? MAX_CRASHES)) {
      // It never started, or keeps dying: restarting will not help.
      this.failure = new Error(`the embedding workers stopped: ${why}`)
      for (const j of this.queue.splice(0)) j.reject(this.failure)
      for (const s of this.slots) {
        s.job?.reject(this.failure)
        void s.worker.terminate()
      }
      return
    }
    this.options.onWarning?.(`an embedding worker stopped (${why}); restarting it`)
    this.spawn()
  }

  async close(): Promise<void> {
    this.closed = true
    const error = new Error('the embedding pool is closed')
    for (const j of this.queue.splice(0)) j.reject(error)
    await Promise.all(
      [...this.slots].map((s) => {
        s.job?.reject(error)
        return s.worker.terminate()
      })
    )
  }
}

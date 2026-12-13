/**
 * Pool of embedding workers (ADR-0013). Texts are grouped into batches of
 * similar length (less padding), handed to idle workers, and returned in input
 * order. A crashed worker is replaced and its batch retried once; too many
 * crashes in a short time stop the pool instead of looping.
 */
import { Worker } from 'node:worker_threads'
import type { WorkerRequest, WorkerResponse, WorkerStartupData } from '../workers/inference.worker'

export interface PoolOptions {
  workerFile: string
  workerData: WorkerStartupData
  size: number
  batchSize?: number
  /** Crashes tolerated within `crashWindowMs` before the pool gives up. */
  maxCrashes?: number
  crashWindowMs?: number
  onWarning?: (message: string) => void
}

interface Job {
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

const BATCH = 32
const MAX_ATTEMPTS = 2

export class EmbedPool {
  private readonly slots = new Set<Slot>()
  private readonly queue: Job[] = []
  private readonly crashes: number[] = []
  private failure: Error | null = null
  private closed = false
  private nextId = 1
  private texts = 0
  private slow = false

  constructor(private readonly options: PoolOptions) {
    for (let i = 0; i < Math.max(1, options.size); i++) this.spawn()
  }

  /** Texts embedded so far, for throughput display. */
  get embedded(): number {
    return this.texts
  }

  /** `urgent` texts (a typed query) go before everything that is waiting. */
  async embed(texts: readonly string[], signal?: AbortSignal, urgent = false): Promise<Float32Array[]> {
    if (texts.length === 0) return []
    const size = this.options.batchSize ?? BATCH
    const order = texts.map((_, i) => i).sort((a, b) => texts[a].length - texts[b].length)
    const out = new Array<Float32Array>(texts.length)
    const batches: Promise<void>[] = []
    for (let i = 0; i < order.length; i += size) {
      const part = order.slice(i, i + size)
      batches.push(
        this.run(
          part.map((x) => texts[x]),
          signal,
          urgent
        ).then(({ vectors, dim }) => part.forEach((x, r) => (out[x] = vectors.slice(r * dim, (r + 1) * dim))))
      )
    }
    await Promise.all(batches)
    return out
  }

  private run(texts: string[], signal: AbortSignal | undefined, urgent: boolean): Promise<{ vectors: Float32Array; dim: number }> {
    return new Promise((resolve, reject) => {
      const error = this.failure ?? (this.closed ? new Error('the embedding pool is closed') : null)
      if (error) return reject(error)
      this.queue[urgent ? 'unshift' : 'push']({ texts, attempts: 0, signal, resolve, reject })
      this.dispatch()
    })
  }

  private dispatch(): void {
    for (const slot of this.slots) {
      if (!slot.ready || slot.job) continue
      let job = this.queue.shift()
      while (job?.signal?.aborted) {
        job.reject(new Error('embedding cancelled'))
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
        if (msg.backend === 'wasm' && !this.slow) {
          this.slow = true
          this.options.onWarning?.('no native ONNX Runtime on this machine: indexing uses WebAssembly and takes longer')
        }
      } else if (msg.type === 'embedBatchResult') {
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
    const now = Date.now()
    this.crashes.push(now)
    while (this.crashes[0] < now - (this.options.crashWindowMs ?? 5 * 60_000)) this.crashes.shift()
    const { job } = slot
    if (job) {
      if (job.attempts < MAX_ATTEMPTS) this.queue.unshift(job)
      else job.reject(new Error(`embedding failed twice: ${why}`))
    }
    if (!slot.ready || this.crashes.length > (this.options.maxCrashes ?? 3)) {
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

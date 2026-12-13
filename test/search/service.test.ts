import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SearchService, type SearchState, type WorkerPort } from '../../src/extension/search/service'
import type { SearchRequest, SearchResponse, SearchWorkerData } from '../../src/workers/search.worker'

const summary = { files: 3, chunks: 9, updated: 3, removed: 0, skipped: 0, limited: false, durationMs: 5 }

/** Stands in for the worker thread: records requests, lets the test answer them. */
class FakeWorker implements WorkerPort {
  readonly sent: SearchRequest[] = []
  readonly terminate = vi.fn(async () => undefined)
  private readonly handlers: Record<string, (arg: never) => void> = {}
  postMessage(m: SearchRequest): void {
    this.sent.push(m)
  }
  on(event: string, f: (arg: never) => void): void {
    this.handlers[event] = f
  }
  emit(event: 'message', arg: SearchResponse): void
  emit(event: 'error', arg: Error): void
  emit(event: 'exit', arg: number): void
  emit(event: string, arg: unknown): void {
    this.handlers[event](arg as never)
  }
  ready(reason: string | null = null): void {
    this.emit('message', { type: 'ready', files: 1, chunks: 2, reason })
  }
}

describe('SearchService', () => {
  let workers: FakeWorker[]
  let log: { info: ReturnType<typeof vi.fn<(m: string) => void>>; warn: ReturnType<typeof vi.fn<(m: string) => void>> }
  let service: SearchService
  let states: SearchState['kind'][]

  beforeEach(() => {
    vi.useFakeTimers()
    workers = []
    log = { info: vi.fn<(m: string) => void>(), warn: vi.fn<(m: string) => void>() }
    service = new SearchService({
      workerFile: 'x.js',
      workerData: {} as SearchWorkerData,
      log,
      debounceMs: 100,
      createWorker: (): WorkerPort => {
        workers.push(new FakeWorker())
        return workers[workers.length - 1]
      },
    })
    states = []
    service.onDidChangeState((s) => states.push(s.kind))
  })
  afterEach(() => vi.useRealTimers())

  const tick = (): Promise<void> => vi.advanceTimersByTimeAsync(0).then(() => undefined)

  it('starts one worker for any number of requests and matches answers to questions', async () => {
    const a = service.search('first')
    const b = service.search('second', 5, 'keyword')
    expect(workers).toHaveLength(1)
    workers[0].ready()
    await tick()
    expect(workers[0].sent).toEqual([
      { type: 'search', id: 1, query: 'first', limit: 20, mode: 'hybrid' },
      { type: 'search', id: 2, query: 'second', limit: 5, mode: 'keyword' },
    ])
    const reply = { hits: [], durationMs: 1, files: 1, chunks: 2 }
    workers[0].emit('message', { type: 'failed', id: 1, message: 'nope' })
    workers[0].emit('message', { type: 'done', id: 2, result: reply })
    await expect(a).rejects.toThrow('nope')
    expect(await b).toBe(reply)
  })

  it('reports progress and the finished index', async () => {
    const done = service.build()
    workers[0].ready('index format 0 is not 1')
    await tick()
    workers[0].emit('message', { type: 'progress', progress: { phase: 'embedding', done: 1, total: 3 } })
    workers[0].emit('message', { type: 'done', id: 1, result: summary })
    expect(await done).toEqual(summary)
    expect(states).toEqual(['starting', 'ready', 'indexing', 'ready'])
    expect(service.state).toEqual({ kind: 'ready', files: 3, chunks: 9, limited: false })
    expect(log.warn.mock.calls[0][0]).toMatch(/will be rebuilt: index format 0/)
  })

  it('rejects everything in flight when the worker dies, and can be started again', async () => {
    const lost = service.search('x')
    workers[0].ready()
    await tick()
    workers[0].emit('exit', 1)
    await expect(lost).rejects.toThrow(/ended with code 1/)
    expect(service.state.kind).toBe('failed')
    const again = service.search('y')
    expect(workers).toHaveLength(2)
    workers[1].ready()
    await tick()
    workers[1].emit('message', { type: 'done', id: 2, result: { hits: [], durationMs: 1, files: 1, chunks: 2 } })
    expect((await again).files).toBe(1)
  })

  it('surfaces a worker that cannot start', async () => {
    const start = service.start()
    workers[0].emit('message', { type: 'fatal', message: 'wasm missing' })
    await expect(start).rejects.toThrow('wasm missing')
    expect(service.state).toEqual({ kind: 'failed', reason: 'wasm missing' })
  })

  it('collects file changes into one update, and ignores them before the index exists', async () => {
    service.fileChanged('early.ts')
    expect(workers).toHaveLength(0)
    void service.start()
    workers[0].ready()
    await tick()
    service.fileChanged('a.ts')
    service.fileChanged('b.ts')
    service.fileChanged('a.ts')
    await vi.advanceTimersByTimeAsync(150)
    expect(workers[0].sent).toEqual([{ type: 'update', id: 1, files: ['a.ts', 'b.ts'] }])
  })

  it('tries the files of a failed update again with the next change', async () => {
    void service.start()
    workers[0].ready()
    await tick()
    service.fileChanged('a.ts')
    await vi.advanceTimersByTimeAsync(150)
    workers[0].emit('message', { type: 'failed', id: 1, message: 'git failed' })
    await tick()
    expect(log.warn.mock.calls[0][0]).toMatch(/could not update.*git failed/)
    service.fileChanged('b.ts')
    await vi.advanceTimersByTimeAsync(150)
    expect(workers[0].sent[1]).toEqual({ type: 'update', id: 2, files: ['a.ts', 'b.ts'] })
  })

  it('lets the worker save before stopping it, but does not wait forever', async () => {
    void service.start()
    workers[0].ready()
    await tick()
    const closed = service.dispose()
    await tick()
    expect(workers[0].sent).toEqual([{ type: 'close', id: 1 }])
    expect(workers[0].terminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(6000)
    await closed
    expect(workers[0].terminate).toHaveBeenCalledOnce()
  })
})

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { compileInferenceWorker, compileSearchWorker } from '../helpers/compileWorker'
import { SearchService, type WorkerPort } from '../../src/extension/search/service'
import type { SearchWorkerData } from '../../src/workers/search.worker'

/**
 * The search feature end to end without VS Code: the real service, the real
 * search worker with its embedding workers (deterministic vectors instead of the
 * model) and real files. Every thread runs behind the network interceptor.
 */
const ROOT = process.cwd()
const TOKENIZER = path.join(ROOT, 'test', 'fixtures', 'tokenizer')
const INTERCEPTOR = path.join(ROOT, 'test', 'egress', 'interceptor.cjs')

let searchWorker: string
let embedWorker: string
let root: string
let attempts: unknown[]
const services: SearchService[] = []

const guarded = (file: string): string => {
  const wrapper = path.join(path.dirname(file), `guarded-${path.basename(file)}`)
  fs.writeFileSync(wrapper, `require(${JSON.stringify(INTERCEPTOR)});\nrequire(${JSON.stringify(file)});\n`)
  return wrapper
}
const write = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), text)
}
const start = (over: Partial<SearchWorkerData> = {}): { service: SearchService; warnings: string[] } => {
  const warnings: string[] = []
  const service = new SearchService({
    workerFile: searchWorker,
    workerData: {
      root,
      indexDir: path.join(root, '.index'),
      modelId: 'fake',
      dim: 384,
      wasmDir: path.join(ROOT, 'node_modules', '@vscode', 'tree-sitter-wasm', 'wasm'),
      embedWorkerFile: embedWorker,
      embed: {
        tokenizerJsonPath: path.join(TOKENIZER, 'tokenizer.json'),
        tokenizerConfigPath: path.join(TOKENIZER, 'tokenizer_config.json'),
        fakeSession: true,
      },
      poolSize: 2,
      exclude: ['.index', '**/generated/**'],
      maxChunks: 1000,
      ...over,
    },
    log: { info: (): void => undefined, warn: (m): void => void warnings.push(m) },
    debounceMs: 20,
    createWorker: (file, data): WorkerPort => {
      const w = new Worker(file, { workerData: data })
      w.on('message', (m: { type: string }) => m.type === '__egress_attempt__' && attempts.push(m))
      return w
    },
  })
  services.push(service)
  return { service, warnings }
}

beforeAll(() => {
  embedWorker = guarded(compileInferenceWorker())
  searchWorker = guarded(compileSearchWorker())
})
afterAll(() => {
  for (const f of [searchWorker, embedWorker]) fs.rmSync(path.dirname(f), { recursive: true, force: true })
})
beforeEach(() => {
  attempts = []
  root = fs.realpathSync(fs.mkdtempSync(path.join(ROOT, '.vitest-tmp', 'search-')))
  execFileSync('git', ['init', '-q'], { cwd: root })
  write('src/retry.ts', 'export function retryRequest(times: number) {\n  return backoff(times)\n}\n')
  write('src/mailer.py', 'class Mailer:\n    def send_welcome_email(self, address):\n        return self.smtp.send(address)\n')
  write('src/generated/api.ts', 'export function retryGenerated() {}\n')
})
afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.dispose()))
  fs.rmSync(root, { recursive: true, force: true })
  expect(attempts).toEqual([])
})

describe('search, end to end', () => {
  it('indexes a folder and returns whole functions with a marked preview', async () => {
    const { service, warnings } = start()
    expect(await service.build()).toMatchObject({ files: 2, limited: false })
    const { hits, files } = await service.search('retry a request')
    expect(files).toBe(2)
    expect(hits[0]).toMatchObject({ file: 'src/retry.ts', symbol: 'retryRequest', startLine: 1, endLine: 3 })
    expect(hits[0].preview.lines[0].text).toBe('export function retryRequest(times: number) {')
    expect(hits[0].preview.lines[0].marks).toEqual([[16, 28]])
    expect((await service.search('welcome email', 5, 'keyword')).hits[0]).toMatchObject({ file: 'src/mailer.py' })
    expect((await service.search('generated', 5, 'keyword')).hits).toEqual([])
    expect(warnings).toEqual([])
  }, 60_000)

  it('follows file changes, and a later session opens the saved index without redoing work', async () => {
    const first = start().service
    await first.build()
    write('src/queue.ts', 'export function drainMessageQueue() {\n  return consume()\n}\n')
    fs.rmSync(path.join(root, 'src/mailer.py'))
    first.fileChanged('src/queue.ts')
    first.fileChanged('src/mailer.py')
    const symbols = async (s: SearchService, q: string): Promise<(string | null)[]> =>
      (await s.search(q, 5, 'keyword')).hits.map((h) => h.symbol)
    await expect.poll(() => symbols(first, 'drain the message queue'), { timeout: 10_000 }).toEqual(['drainMessageQueue'])
    expect(await symbols(first, 'welcome email')).toEqual([])
    await first.dispose()

    const second = start().service
    expect(await second.build()).toMatchObject({ files: 2, updated: 0, removed: 0 })
    expect(await symbols(second, 'drain the message queue')).toEqual(['drainMessageQueue'])
    expect(await second.build(true)).toMatchObject({ files: 2, updated: 2 })
  }, 60_000)

  it('reports a worker that cannot start instead of hanging', async () => {
    const { service } = start({ wasmDir: path.join(root, 'nowhere') })
    await expect(service.build()).rejects.toThrow(/tree-sitter/)
    expect(service.state).toMatchObject({ kind: 'failed' })
  }, 60_000)
})

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Worker } from 'node:worker_threads'
import { compileInferenceWorker } from '../helpers/compileWorker'
import type { WorkerResponse } from '../../src/workers/inference.worker'
import { ensureEmbeddingModel } from '../../src/tools/downloadModel'

/**
 * Layer 3 — the real M1 acceptance criterion: real model, real tokenizer,
 * real worker thread, real latency numbers. Downloads ~22MB on first run
 * (idempotent after) so it's gated behind AEGIS_INTEGRATION=1 and skipped in
 * CI by default.
 */
const runIntegration = process.env.AEGIS_INTEGRATION === '1'

describe.skipIf(!runIntegration)('inference worker — real model integration', () => {
  let worker: Worker

  beforeAll(async () => {
    const { onnxPath, tokenizerJsonPath, tokenizerConfigPath } = await ensureEmbeddingModel()
    const workerFile = compileInferenceWorker()
    worker = new Worker(workerFile, {
      workerData: { onnxPath, tokenizerJsonPath, tokenizerConfigPath },
    })
    await waitForMessage(worker, (msg) => msg.type === 'ready')
  }, 120_000)

  afterAll(async () => {
    await worker.terminate()
  })

  const embed = async (id: number, texts: string[]): Promise<{ rows: Float32Array[]; durationMs: number }> => {
    worker.postMessage({ type: 'embedBatch', id, texts })
    const r = await waitForMessage(worker, (msg) => 'id' in msg && msg.id === id)
    if (r.type !== 'embedBatchResult') throw new Error(JSON.stringify(r))
    return { rows: texts.map((_, i) => r.vectors.slice(i * r.dim, (i + 1) * r.dim)), durationMs: r.durationMs }
  }
  const dot = (a: Float32Array, b: Float32Array): number => a.reduce((s, x, i) => s + x * b[i], 0)

  it('puts a question closer to the code that answers it than to other code', async () => {
    const { rows } = await embed(1, [
      'where do we retry failed webhook deliveries?',
      'async function redeliverWebhook(event) { for (let attempt = 0; attempt < 5; attempt++) { if (await post(event)) return } }',
      'function formatCurrency(amount, locale) { return new Intl.NumberFormat(locale).format(amount) }',
    ])
    expect(rows[0]).toHaveLength(384)
    expect(Math.hypot(...rows[0])).toBeCloseTo(1, 4)
    expect(dot(rows[0], rows[1])).toBeGreaterThan(dot(rows[0], rows[2]) + 0.1)
  })

  it('changes a vector only slightly when it is padded inside a batch (int8 model)', async () => {
    const text = 'function parseConfig(raw) { return JSON.parse(raw) }'
    const alone = (await embed(2, [text])).rows[0]
    const batched = (await embed(3, [text, 'a considerably longer text '.repeat(20)])).rows[0]
    expect(dot(alone, batched)).toBeGreaterThan(0.97)
  })

  it('logs latency for a query and for a batch of 32 chunks', async () => {
    const query: number[] = []
    for (let i = 0; i < 6; i++) query.push((await embed(10 + i, ['where do we retry failed webhook deliveries?'])).durationMs)
    const p50 = query.slice(1).sort((a, b) => a - b)[2]
    const batch = (await embed(20, Array.from({ length: 32 }, (_, i) => `function sample${i}() { return compute(${i}) }`))).durationMs
    console.log(`[embedding latency] query p50 ${p50.toFixed(2)} ms; batch of 32 ${batch.toFixed(1)} ms`)
    expect(p50).toBeGreaterThan(0)
  }, 60_000)
})

function waitForMessage(worker: Worker, predicate: (msg: WorkerResponse) => boolean): Promise<WorkerResponse> {
  return new Promise((resolve, reject) => {
    const onMessage = (msg: WorkerResponse): void => {
      if (predicate(msg)) {
        worker.off('message', onMessage)
        worker.off('error', onError)
        resolve(msg)
      }
    }
    const onError = (err: Error): void => {
      worker.off('message', onMessage)
      worker.off('error', onError)
      reject(err)
    }
    worker.on('message', onMessage)
    worker.on('error', onError)
  })
}

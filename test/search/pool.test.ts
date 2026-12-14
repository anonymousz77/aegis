import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { EmbedPool, PoisonedTextError } from '../../src/search/pool'
import type { WorkerStartupData } from '../../src/workers/inference.worker'

/** Answers every batch with one number per text, and dies of a text with "bad" in it. */
const WORKER = `
const { parentPort, workerData } = require('node:worker_threads')
parentPort.on('message', ({ id, texts }) => {
  if (workerData.broken || texts.some((t) => t.includes('bad'))) process.exit(7)
  parentPort.postMessage({ type: 'embedBatchResult', id, dim: 1, vectors: Float32Array.from(texts, (t) => t.length) })
})
parentPort.postMessage({ type: 'ready', backend: 'native' })
`

let dir: string
let pool: EmbedPool
const start = (size: number, broken = false): EmbedPool =>
  (pool = new EmbedPool({ workerFile: path.join(dir, 'worker.cjs'), workerData: { broken } as unknown as WorkerStartupData, size, batchSize: 1 }))

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-pool-'))
  fs.writeFileSync(path.join(dir, 'worker.cjs'), WORKER)
})
afterEach(() => pool.close())
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('EmbedPool', () => {
  it.each([1, 3])('survives several files that stop their workers (%i workers)', async (size) => {
    start(size)
    const bad = ['bad one', 'bad two', 'bad three'].map((t) => pool.embed([t, `${t} again`, `${t} and again`]))
    const good = pool.embed(['ok', 'fine'])
    for (const r of await Promise.allSettled(bad)) expect(r.status === 'rejected' && r.reason).toBeInstanceOf(PoisonedTextError)
    expect((await good).map((v) => v[0])).toEqual([2, 4])
    expect(pool.backend).toBe('native')
  }, 30_000)

  it('counts a bad file once, however many of its batches stop a worker', async () => {
    start(4)
    const many = (name: string): string[] => Array.from({ length: 40 }, (_, i) => `bad ${name} ${i}`)
    const bad = ['one', 'two', 'three'].map((name) => pool.embed(many(name)))
    const good = pool.embed(['ok'])
    for (const r of await Promise.allSettled(bad)) expect(r.status === 'rejected' && r.reason).toBeInstanceOf(PoisonedTextError)
    expect((await good).map((v) => v[0])).toEqual([2])
  }, 60_000)

  it('stops when no worker gets anything done', async () => {
    start(2, true)
    const all = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => pool.embed([`text ${i}`])))
    expect(all.every((r) => r.status === 'rejected')).toBe(true)
    await expect(pool.embed(['one more'])).rejects.toThrow('the embedding workers stopped')
  }, 30_000)
})

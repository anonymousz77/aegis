import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Worker } from 'node:worker_threads'
import { compileInferenceWorker } from '../helpers/compileWorker'
import { createMockTextDocument, Uri, window } from '../__mocks__/vscode'
import type * as vscode from 'vscode'

/**
 * Runtime half of the privacy guarantee (ADR-0008). Node's JS networking
 * surface is replaced by a recorder that refuses every attempt, then each
 * feature is exercised end to end. Any attempt fails the test. Worker threads
 * load the same interceptor before the worker module.
 */

 
const { attempts } = require('./interceptor.cjs') as { attempts: Array<{ api: string; target: string }> }

const ROOT = path.resolve(__dirname, '../..')
const FIXTURES = path.join(ROOT, 'test/fixtures')

function allFixtureFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? allFixtureFiles(p) : [p]
  })
}

describe('egress — runtime interception', () => {
  beforeAll(() => {
    attempts.length = 0
  })

  afterAll(() => {
    expect(attempts).toEqual([])
  })

  it('the interceptor really blocks and records (self-test)', async () => {
    const net = await import('node:net')
    expect(() => net.connect(443, 'example.com')).toThrow(/egress blocked/)
    await expect(fetch('https://example.com')).rejects.toThrow(/egress blocked/)
    expect(attempts.map((a) => a.api)).toEqual(['net.connect', 'fetch'])
    attempts.length = 0
  })

  it('stage-1 scanning of every fixture makes no network call', async () => {
    const { scan } = await import('../../src/core/secrets/pipeline')
    const fakes = await import('../helpers/fakeSecrets')
    for (const file of allFixtureFiles(FIXTURES)) {
      scan(fs.readFileSync(file, 'utf-8'), { filePath: file })
    }
    const text = Object.values(fakes)
      .filter((v): v is string => typeof v === 'string')
      .map((v, i) => `const k${i} = "${v}"`)
      .join('\n')
    expect(scan(text, { filePath: '/repo/src/app.ts' }).length).toBeGreaterThan(0)
    expect(attempts).toEqual([])
  })

  it('extension activation, diagnostics, hover and verify-offline make no network call', async () => {
    const ext = await import('../../src/extension/extension')
    const { SecretsHoverProvider } = await import('../../src/extension/diagnostics/hover')
    void SecretsHoverProvider
    const fakes = await import('../helpers/fakeSecrets')
    const doc = createMockTextDocument(`const key = "${fakes.FAKE_GITHUB_PAT}"\n`, '/repo/src/app.ts')
    window.visibleTextEditors.push({ document: doc })
    fs.mkdirSync(path.join(ROOT, '.vitest-tmp'), { recursive: true })
    const storage = fs.mkdtempSync(path.join(ROOT, '.vitest-tmp', 'egress-'))
    const context = {
      subscriptions: [] as Array<{ dispose(): void }>,
      globalStorageUri: Uri.file(storage),
      asAbsolutePath: (p: string) => `${storage}/extension/${p}`,
    } as unknown as vscode.ExtensionContext
    const api = ext.activate(context)
    expect(api.guard.stats()).toMatchObject({ allowed: 0, blocked: 0 })
    const { verifyOfflineMode } = await import('../../src/extension/models')
    const summary = await verifyOfflineMode(api.guard, storage)
    expect(summary).toContain('0 allowed and 0 blocked')
    ext.deactivate()
    window.visibleTextEditors.length = 0
    expect(attempts).toEqual([])
  })

  it('the embedding worker makes no network call', async () => {
    const workerFile = compileInferenceWorker()
    const wrapper = path.join(path.dirname(workerFile), 'egress-wrapper.cjs')
    fs.writeFileSync(
      wrapper,
      `require(${JSON.stringify(path.join(__dirname, 'interceptor.cjs'))});\nrequire(${JSON.stringify(workerFile)});\n`
    )
    const workerAttempts: unknown[] = []
    const worker = new Worker(wrapper, {
      workerData: {
        tokenizerJsonPath: path.join(FIXTURES, 'tokenizer/tokenizer.json'),
        tokenizerConfigPath: path.join(FIXTURES, 'tokenizer/tokenizer_config.json'),
        fakeSession: true,
      },
    })
    try {
      const result = await new Promise<number>((resolve, reject) => {
        worker.on('error', reject)
        worker.on('message', (msg: { type: string; vectors?: number[][] }) => {
          if (msg.type === '__egress_attempt__') workerAttempts.push(msg)
          if (msg.type === 'ready') {
            worker.postMessage({ type: 'embedBatch', id: 'b', texts: ['function retry() {}', 'const x = 1'] })
          }
          if (msg.type === 'embedBatchResult') resolve(msg.vectors?.length ?? 0)
          if (msg.type === 'error') reject(new Error(JSON.stringify(msg)))
        })
      })
      expect(result).toBe(2)
    } finally {
      await worker.terminate()
    }
    expect(workerAttempts).toEqual([])
  }, 30_000)
})

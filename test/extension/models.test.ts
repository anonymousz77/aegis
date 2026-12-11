import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { window, setMockConfig, resetMockConfig, Uri } from '../__mocks__/vscode'
import { ConfigService } from '../../src/extension/config'
import { downloadModels, verifyOfflineMode, summarize, modelBaseDir } from '../../src/extension/models'
import { EgressGuard, type Transport } from '../../src/net/guard'
import type { ModelManifest } from '../../src/net/manifest'
import type { Logger } from '../../src/extension/log'
import type * as vscode from 'vscode'

const content = Buffer.from('fake-model-bytes')
const model: ModelManifest = {
  id: 'test-model',
  description: 'test',
  license: 'MIT',
  source: 'test',
  files: [
    {
      path: 'onnx/model.onnx',
      url: 'https://huggingface.co/o/m/resolve/abc/onnx/model.onnx',
      size: content.length,
      sha256: crypto.createHash('sha256').update(content).digest('hex'),
    },
  ],
}

function transport(): Transport & { count: number } {
  const t = (async () => {
    t.count++
    return {
      status: 200,
      headers: {},
      body: (async function* (): AsyncGenerator<Uint8Array> {
        yield content
      })(),
      destroy: (): void => undefined,
    }
  }) as unknown as Transport & { count: number }
  t.count = 0
  return t
}

const log: Logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), dispose: vi.fn() }

describe('model commands', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-models-'))
    resetMockConfig()
    window.showInformationMessage.mockReset()
    window.showErrorMessage.mockReset()
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function guard(t: Transport): EgressGuard {
    return new EgressGuard({ allowedUrls: [model.files[0].url], allowedRedirectHostSuffixes: [], transport: t })
  }

  it('asks for consent when offlineOnly is on and does nothing if declined', async () => {
    setMockConfig({ offlineOnly: true })
    window.showInformationMessage.mockResolvedValueOnce(undefined)
    const t = transport()
    expect(await downloadModels(guard(t), dir, new ConfigService(), log, model)).toBe(false)
    expect(t.count).toBe(0)
    expect(window.showInformationMessage.mock.calls[0][1]).toMatchObject({ modal: true })
  })

  it('downloads and verifies after consent', async () => {
    setMockConfig({ offlineOnly: true })
    window.showInformationMessage.mockResolvedValueOnce('Download')
    const t = transport()
    expect(await downloadModels(guard(t), dir, new ConfigService(), log, model)).toBe(true)
    expect(t.count).toBe(1)
    expect(fs.readFileSync(path.join(dir, 'test-model', 'onnx', 'model.onnx')).equals(content)).toBe(true)
  })

  it('skips the prompt when offlineOnly is off, and skips the network when already verified', async () => {
    setMockConfig({ offlineOnly: false })
    const t = transport()
    expect(await downloadModels(guard(t), dir, new ConfigService(), log, model)).toBe(true)
    expect(await downloadModels(guard(t), dir, new ConfigService(), log, model)).toBe(true)
    expect(t.count).toBe(1)
    expect(window.showInformationMessage).not.toHaveBeenCalled()
  })

  it('reports a failed download', async () => {
    setMockConfig({ offlineOnly: false })
    const failing = (async () => {
      throw new Error('ECONNRESET')
    }) as unknown as Transport
    expect(await downloadModels(guard(failing), dir, new ConfigService(), log, model)).toBe(false)
    expect(window.showErrorMessage.mock.calls[0][0]).toContain('ECONNRESET')
  })

  it('verify-offline reports counts, destinations and each model state', async () => {
    const g = guard(transport())
    await expect(g.get('https://example.com/')).rejects.toThrow()
    window.showInformationMessage.mockResolvedValue(undefined)
    expect(await verifyOfflineMode(g, dir, model)).toContain('0 allowed and 1 blocked')
    expect(await verifyOfflineMode(g, dir, model)).toContain('not installed')
    const detail = window.showInformationMessage.mock.calls[0][1].detail as string
    expect(detail).toContain(model.files[0].url)
    expect(detail).toContain('Last blocked: https://example.com/')
    fs.mkdirSync(path.join(dir, 'test-model', 'onnx'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'test-model', 'onnx', 'model.onnx'), 'tampered!!!!!!!!')
    expect(await verifyOfflineMode(g, dir, model)).toContain('CORRUPT')
    fs.writeFileSync(path.join(dir, 'test-model', 'onnx', 'model.onnx'), content)
    expect(await verifyOfflineMode(g, dir, model)).toContain('SHA-256 verified')
  })

  it('summarize and modelBaseDir', () => {
    expect(summarize([{ path: 'a', status: 'ok' }])).toBe('verified')
    expect(summarize([{ path: 'a', status: 'ok' }, { path: 'b', status: 'missing' }])).toBe('missing')
    expect(summarize([{ path: 'a', status: 'corrupt' }, { path: 'b', status: 'missing' }])).toBe('corrupt')
    const ctx = { globalStorageUri: Uri.file('/store') } as unknown as vscode.ExtensionContext
    expect(modelBaseDir(ctx)).toBe(path.join('/store', 'models'))
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { window, commands, setMockConfig, resetMockConfig, Uri } from '../__mocks__/vscode'
import { ConfigService } from '../../src/extension/config'
import { downloadModels, installModelFromFolder, verifyOfflineMode, summarize, modelBaseDir } from '../../src/extension/models'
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

  it('asks for consent by default and does nothing if declined', async () => {
    setMockConfig({ 'search.askBeforeDownload': true })
    window.showInformationMessage.mockResolvedValueOnce(undefined)
    const t = transport()
    expect(await downloadModels(guard(t), dir, new ConfigService(), log, model)).toBe(false)
    expect(t.count).toBe(0)
    expect(window.showInformationMessage.mock.calls[0][1]).toMatchObject({ modal: true })
  })

  it('downloads and verifies after consent', async () => {
    setMockConfig({ 'search.askBeforeDownload': true })
    window.showInformationMessage.mockResolvedValueOnce('Download')
    const t = transport()
    expect(await downloadModels(guard(t), dir, new ConfigService(), log, model)).toBe(true)
    expect(t.count).toBe(1)
    expect(fs.readFileSync(path.join(dir, 'test-model', 'onnx', 'model.onnx')).equals(content)).toBe(true)
  })

  it('skips the prompt when asking is switched off, and skips the network when already verified', async () => {
    setMockConfig({ 'search.askBeforeDownload': false })
    const t = transport()
    expect(await downloadModels(guard(t), dir, new ConfigService(), log, model)).toBe(true)
    expect(await downloadModels(guard(t), dir, new ConfigService(), log, model)).toBe(true)
    expect(t.count).toBe(1)
    expect(window.showInformationMessage).not.toHaveBeenCalled()
  })

  it('counts already-verified files toward progress and only fetches the missing ones', async () => {
    setMockConfig({ 'search.askBeforeDownload': false })
    const two: ModelManifest = {
      ...model,
      files: [model.files[0], { ...model.files[0], path: 'tok.json', url: 'https://huggingface.co/o/m/resolve/abc/tok.json' }],
    }
    fs.mkdirSync(path.join(dir, 'test-model', 'onnx'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'test-model', 'onnx', 'model.onnx'), content)
    const t = transport()
    const g = new EgressGuard({ allowedUrls: two.files.map((f) => f.url), allowedRedirectHostSuffixes: [], transport: t })
    const reports: Array<{ increment: number }> = []
    type Task = Parameters<typeof window.withProgress>[1]
    window.withProgress.mockImplementationOnce(async (_o: unknown, task: Task) =>
      task(
        { report: (r: unknown) => void reports.push(r as { increment: number }) },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) }
      )
    )
    expect(await downloadModels(g, dir, new ConfigService(), log, two)).toBe(true)
    expect(t.count).toBe(1)
    expect(reports.reduce((a, r) => a + r.increment, 0)).toBe(100)
  })

  it('reports a failed download', async () => {
    setMockConfig({ 'search.askBeforeDownload': false })
    const failing = (async () => {
      throw new Error('ECONNRESET')
    }) as unknown as Transport
    expect(await downloadModels(guard(failing), dir, new ConfigService(), log, model)).toBe(false)
    expect(window.showErrorMessage.mock.calls[0][0]).toContain('ECONNRESET')
  })

  describe('installModelFromFolder', () => {
    const target = (): string => path.join(dir, 'test-model', 'onnx', 'model.onnx')
    const pick = (files: Record<string, Buffer>): string => {
      const from = fs.mkdtempSync(path.join(dir, 'usb-'))
      for (const [name, data] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(from, name)), { recursive: true })
        fs.writeFileSync(path.join(from, name), data)
      }
      window.showOpenDialog.mockResolvedValueOnce([Uri.file(from)])
      return from
    }

    it.each(['model.onnx', 'onnx/model.onnx'])('installs %s when it matches the manifest', async (name) => {
      pick({ [name]: content })
      expect(await installModelFromFolder(dir, log, model)).toBe(true)
      expect(fs.readFileSync(target()).equals(content)).toBe(true)
      expect(fs.readdirSync(path.dirname(target()))).toEqual(['model.onnx'])
    })

    it('refuses a file with other content and leaves what was there', async () => {
      fs.mkdirSync(path.dirname(target()), { recursive: true })
      fs.writeFileSync(target(), 'before')
      pick({ 'model.onnx': Buffer.from('FAKE-model-bytes') })
      expect(await installModelFromFolder(dir, log, model)).toBe(false)
      expect(window.showErrorMessage.mock.calls[0][0]).toMatch(/not the file this version of Aegis expects/)
      expect(fs.readFileSync(target(), 'utf8')).toBe('before')
      expect(fs.readdirSync(path.dirname(target()))).toEqual(['model.onnx'])
    })

    it('names a missing file, and does nothing when the dialog is closed', async () => {
      pick({})
      expect(await installModelFromFolder(dir, log, model)).toBe(false)
      expect(window.showErrorMessage.mock.calls[0][0]).toMatch(/model\.onnx is not in/)
      window.showOpenDialog.mockResolvedValueOnce(undefined)
      expect(await installModelFromFolder(dir, log, model)).toBe(false)
      expect(window.showErrorMessage).toHaveBeenCalledOnce()
    })
  })

  it('offers the folder when a download fails', async () => {
    setMockConfig({ 'search.askBeforeDownload': false })
    window.showErrorMessage.mockResolvedValueOnce('Install from Folder…')
    const failing = (async () => Promise.reject(new Error('proxy'))) as unknown as Transport
    expect(await downloadModels(guard(failing), dir, new ConfigService(), log, model)).toBe(false)
    await vi.waitFor(() => expect(commands.executeCommand).toHaveBeenCalledWith('aegis.installModelFromFolder'))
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
    window.showInformationMessage.mockResolvedValueOnce('Download Search Model')
    expect(await verifyOfflineMode(g, dir, model)).toContain('CORRUPT')
    expect(commands.executeCommand).toHaveBeenCalledWith('aegis.downloadModels')
    expect(window.showInformationMessage.mock.calls.at(-1)?.[2]).toBe('Download Search Model')
    fs.writeFileSync(path.join(dir, 'test-model', 'onnx', 'model.onnx'), content)
    expect(await verifyOfflineMode(g, dir, model)).toContain('SHA-256 verified')
    expect(window.showInformationMessage.mock.calls.at(-1)?.length).toBe(2)
  })

  it('summarize and modelBaseDir', () => {
    expect(summarize([{ path: 'a', status: 'ok' }])).toBe('verified')
    expect(summarize([{ path: 'a', status: 'ok' }, { path: 'b', status: 'missing' }])).toBe('missing')
    expect(summarize([{ path: 'a', status: 'corrupt' }, { path: 'b', status: 'missing' }])).toBe('corrupt')
    const ctx = { globalStorageUri: Uri.file('/store') } as unknown as vscode.ExtensionContext
    expect(modelBaseDir(ctx)).toBe(path.join('/store', 'models'))
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as vscode from 'vscode'
import { AegisStatusBar } from '../../src/extension/statusBar'

describe('AegisStatusBar', () => {
  let bar: AegisStatusBar
  let item: ReturnType<typeof vscode.window.createStatusBarItem>

  beforeEach(() => {
    vi.clearAllMocks()
    bar = new AegisStatusBar({ subscriptions: [] } as unknown as vscode.ExtensionContext)
    item = vi.mocked(vscode.window.createStatusBarItem).mock.results[0].value
  })

  it('starts visible, as local, and leads to the offline check', () => {
    expect(item.show).toHaveBeenCalledOnce()
    expect(item.text).toBe('$(shield) Aegis: Local')
    expect(item.command).toBe('aegis.verifyOfflineMode')
  })

  it('shows indexing progress and returns to what it showed before', () => {
    bar.setStage2({ kind: 'failed', reason: 'bad hash' })
    bar.setIndexing(0)
    expect(item.text).toContain('Indexing 0%')
    expect(item.tooltip).toContain('bad hash')
    bar.setIndexing(42)
    expect(item.text).toContain('42%')
    bar.setIndexing(null)
    expect(item.text).toBe('$(warning) Aegis: Local (ML off)')
  })

  it('names the stage-2 runtime, and says when it is off', () => {
    bar.setStage2({ kind: 'ready', backend: 'wasm' })
    expect(item.tooltip).toContain('WebAssembly runtime')
    bar.setStage2({ kind: 'ready', backend: 'native' })
    expect(item.tooltip).toContain('native runtime')
    bar.setStage2({ kind: 'disabled' })
    expect(item.tooltip).toContain('disabled in settings')
    expect(item.text).toBe('$(shield) Aegis: Local')
  })

  it('disposes its item', () => {
    bar.dispose()
    expect(item.dispose).toHaveBeenCalledOnce()
  })
})

import { describe, expect, it, vi } from 'vitest'
import { commands, createMockTextDocument, languages, window, workspace, Uri, fireConfigChange } from '../__mocks__/vscode'
import type * as vscode from 'vscode'
import { activate, deactivate } from '../../src/extension/extension'
import { createLogger } from '../../src/extension/log'
import { FAKE_GITHUB_PAT } from '../helpers/fakeSecrets'

function context(): vscode.ExtensionContext {
  return {
    subscriptions: [],
    globalStorageUri: Uri.file('/tmp/aegis-test-storage'),
    asAbsolutePath: (p: string) => `/tmp/aegis-test-extension/${p}`,
  } as unknown as vscode.ExtensionContext
}

describe('activation', () => {
  it('registers commands, providers and listeners, and scans visible editors', async () => {
    const doc = createMockTextDocument(`const t = "${FAKE_GITHUB_PAT}"`, '/repo/src/a.ts')
    window.visibleTextEditors.push({ document: doc })
    const createCollection = languages.createDiagnosticCollection
    const ctx = context()
    const api = activate(ctx)
    expect(api.activationMs).toBeGreaterThanOrEqual(0)
    expect(api.activationMs).toBeLessThan(200)
    const ids = commands.registerCommand.mock.calls.map((c) => c[0])
    expect(ids).toEqual(expect.arrayContaining(['aegis.verifyOfflineMode', 'aegis.downloadModels']))
    expect(ids).not.toContain('aegis.hello')
    expect(languages.registerHoverProvider).toHaveBeenCalledWith({ scheme: 'file' }, expect.anything())
    const collection = createCollection.mock.results.at(-1)?.value as { get(u: unknown): unknown[] | undefined }
    // Scans are asynchronous (stage-2 loads lazily); wait for each to land.
    await vi.waitFor(() => expect(collection.get(doc.uri)?.length).toBe(1))

    // open / close / save / active-editor / config listeners are wired and work
    const open = workspace.onDidOpenTextDocument.mock.calls.at(-1)?.[0] as (d: unknown) => void
    const close = workspace.onDidCloseTextDocument.mock.calls.at(-1)?.[0] as (d: unknown) => void
    const save = workspace.onDidSaveTextDocument.mock.calls.at(-1)?.[0] as (d: unknown) => void
    const active = window.onDidChangeActiveTextEditor.mock.calls.at(-1)?.[0] as (e: unknown) => void
    const doc2 = createMockTextDocument(`k = "${FAKE_GITHUB_PAT}"`, '/repo/src/b.py')
    open(doc2)
    await vi.waitFor(() => expect(collection.get(doc2.uri)?.length).toBe(1))
    close(doc2)
    expect(collection.get(doc2.uri)).toBeUndefined()
    save(doc2)
    await vi.waitFor(() => expect(collection.get(doc2.uri)?.length).toBe(1))
    active(undefined)
    active({ document: doc2 })
    // same version: focusing an already-scanned document does not rescan
    const before = collection.get(doc2.uri)
    active({ document: doc2 })
    expect(collection.get(doc2.uri)).toBe(before)
    // config change rescans every open document (not only visible editors)
    const hidden = createMockTextDocument(`p = "${FAKE_GITHUB_PAT}"`, '/repo/src/hidden.ts')
    workspace.textDocuments.push(hidden)
    fireConfigChange('aegis')
    await vi.waitFor(() => expect(collection.get(hidden.uri)?.length).toBe(1))
    workspace.textDocuments.length = 0
    expect(ctx.subscriptions.length).toBeGreaterThan(5)
    await deactivate()
    window.visibleTextEditors.length = 0
  })

  it('logger forwards to a log output channel', () => {
    const logger = createLogger()
    const channel = window.createOutputChannel.mock.results.at(-1)?.value as Record<string, ReturnType<typeof vi.fn>>
    expect(window.createOutputChannel).toHaveBeenLastCalledWith('Aegis', { log: true })
    logger.info('i')
    logger.warn('w')
    logger.debug('d')
    logger.error('e', new Error('boom'))
    logger.error('plain')
    logger.dispose()
    expect(channel.info).toHaveBeenCalledWith('i')
    expect(channel.warn).toHaveBeenCalledWith('w')
    expect(channel.debug).toHaveBeenCalledWith('d')
    expect(channel.error).toHaveBeenCalledWith('e: boom')
    expect(channel.error).toHaveBeenCalledWith('plain')
    expect(channel.dispose).toHaveBeenCalled()
  })
})

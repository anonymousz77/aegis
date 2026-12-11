import * as vscode from 'vscode'
import { ConfigService } from './config'
import { AegisStatusBar } from './statusBar'
import { SecretsDiagnosticProvider } from './diagnostics/provider'
import { SecretsHoverProvider } from './diagnostics/hover'
import { createLogger } from './log'
import { downloadModels, modelBaseDir, verifyOfflineMode } from './models'
import { createGuard, type EgressGuard } from '../net'

let statusBar: AegisStatusBar | undefined
let diagnosticsProvider: SecretsDiagnosticProvider | undefined

/** Returned from activate() so integration tests can inspect activation cost and the guard. */
export interface AegisApi {
  activationMs: number
  guard: EgressGuard
}

export function activate(context: vscode.ExtensionContext): AegisApi {
  const started = performance.now()
  const log = createLogger()
  const config = new ConfigService()
  const guard = createGuard()
  const baseDir = modelBaseDir(context)
  statusBar = new AegisStatusBar(context)
  diagnosticsProvider = new SecretsDiagnosticProvider(config)

  context.subscriptions.push(
    log,
    vscode.commands.registerCommand('aegis.verifyOfflineMode', () => verifyOfflineMode(guard, baseDir)),
    vscode.commands.registerCommand('aegis.downloadModels', () => downloadModels(guard, baseDir, config, log)),
    config.onDidChange(() => {
      // Thresholds changed: rescan every open document, not only the visible ones.
      for (const document of vscode.workspace.textDocuments) diagnosticsProvider?.scanDocument(document, { force: true })
    }),
    diagnosticsProvider,
    vscode.languages.registerHoverProvider({ scheme: 'file' }, new SecretsHoverProvider(diagnosticsProvider)),
    vscode.workspace.onDidOpenTextDocument((document) => diagnosticsProvider?.scanDocument(document)),
    vscode.workspace.onDidSaveTextDocument((document) => diagnosticsProvider?.scanDocument(document)),
    vscode.workspace.onDidCloseTextDocument((document) => diagnosticsProvider?.clear(document.uri)),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) diagnosticsProvider?.scanDocument(editor.document)
    })
  )

  for (const editor of vscode.window.visibleTextEditors) diagnosticsProvider.scanDocument(editor.document)

  const activationMs = performance.now() - started
  log.info(`activated in ${activationMs.toFixed(1)} ms`)
  return { activationMs, guard }
}

export function deactivate(): void {
  statusBar?.dispose()
  diagnosticsProvider?.dispose()
}

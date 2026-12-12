import * as vscode from 'vscode'
import { ConfigService } from './config'
import { AegisStatusBar } from './statusBar'
import { SecretsDiagnosticProvider } from './diagnostics/provider'
import { SecretsHoverProvider } from './diagnostics/hover'
import { createLogger } from './log'
import { downloadModels, modelBaseDir, verifyOfflineMode } from './models'
import { createGuard, type EgressGuard } from '../net'
import { Stage2Service } from './stage2Service'

let statusBar: AegisStatusBar | undefined
let diagnosticsProvider: SecretsDiagnosticProvider | undefined
let stage2: Stage2Service | undefined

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
  // The model loads lazily on the first scan; activation only constructs the service.
  stage2 = new Stage2Service({ modelDir: context.asAbsolutePath('models') }, log, () => config.get().stage2Enabled)
  const stage2Service = stage2
  context.subscriptions.push(stage2.onDidChangeState((s) => statusBar?.setStage2(s)))
  diagnosticsProvider = new SecretsDiagnosticProvider(
    config,
    () => stage2Service.model(),
    (err) => log.error('stage-2 scoring failed; used stage-1 for this scan', err)
  )

  context.subscriptions.push(
    log,
    vscode.commands.registerCommand('aegis.verifyOfflineMode', () => verifyOfflineMode(guard, baseDir)),
    vscode.commands.registerCommand('aegis.downloadModels', () => downloadModels(guard, baseDir, config, log)),
    config.onDidChange(() => {
      stage2Service.refresh()
      // Thresholds or stage-2 toggled: rescan every open document, not only the visible ones.
      for (const document of vscode.workspace.textDocuments) void diagnosticsProvider?.scanDocument(document, { force: true })
    }),
    diagnosticsProvider,
    vscode.languages.registerHoverProvider({ scheme: 'file' }, new SecretsHoverProvider(diagnosticsProvider)),
    vscode.workspace.onDidOpenTextDocument((document) => void diagnosticsProvider?.scanDocument(document)),
    vscode.workspace.onDidSaveTextDocument((document) => void diagnosticsProvider?.scanDocument(document)),
    vscode.workspace.onDidCloseTextDocument((document) => diagnosticsProvider?.clear(document.uri)),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) void diagnosticsProvider?.scanDocument(editor.document)
    })
  )

  for (const editor of vscode.window.visibleTextEditors) void diagnosticsProvider.scanDocument(editor.document)

  const activationMs = performance.now() - started
  log.info(`activated in ${activationMs.toFixed(1)} ms`)
  return { activationMs, guard }
}

export async function deactivate(): Promise<void> {
  statusBar?.dispose()
  diagnosticsProvider?.dispose()
  await stage2?.dispose()
}

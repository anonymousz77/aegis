import { silenceOrt } from '../runtime/quietOrt'
import * as path from 'node:path'
import * as vscode from 'vscode'
import { ConfigService } from './config'
import { AegisStatusBar } from './statusBar'
import { SecretsDiagnosticProvider } from './diagnostics/provider'
import { SecretsHoverProvider } from './diagnostics/hover'
import { createLogger } from './log'
import { downloadModels, installModelFromFolder, modelBaseDir, verifyOfflineMode } from './models'
import { createGuard, type EgressGuard } from '../net'
import { registerSearch } from './search/register'
import type { SearchController } from './search/controller'
import { Stage2Service } from './stage2Service'
import { ADD_TO_BASELINE, ALLOW_EVERYWHERE, MOVE_TO_ENV, SecretCodeActionProvider } from './codeActions'
import { SuppressionStore } from './suppressions'
import {
  installPreCommitHook,
  moveToEnv,
  notificationText,
  scanGitHistory,
  scanSummary,
  scanWorkspace,
  suppress,
  suppressionRootFor,
  uninstallPreCommitHook,
} from './workflow'

let statusBar: AegisStatusBar | undefined
let diagnosticsProvider: SecretsDiagnosticProvider | undefined
let stage2: Stage2Service | undefined
let search: SearchController | undefined

/** Returned from activate() so that the test of the installed package can look at activation cost, the guard and search. */
export interface AegisApi {
  activationMs: number
  guard: EgressGuard
  search: Pick<SearchController, 'search' | 'state'>
}

export function activate(context: vscode.ExtensionContext): AegisApi {
  silenceOrt() // before the first worker starts: workers only get a copy of the environment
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
  search = registerSearch(context, { guard, modelBaseDir: baseDir, config, log })
  const controller = search
  /** An open search view starts to work as soon as the model is there, however it got there. */
  const afterInstall = async (installing: Promise<boolean>): Promise<boolean> => {
    const installed = await installing
    if (installed && controller.state.kind === 'setup') await controller.open()
    return installed
  }
  context.subscriptions.push(
    search.onDidChangeState((s) =>
      statusBar?.setIndexing(s.kind === 'indexing' && s.total > 0 ? Math.floor((100 * s.done) / s.total) : null)
    )
  )
  const suppressions = new SuppressionStore(suppressionRootFor, (message, detail) => {
    log.warn(`${message} ${detail}`)
    void vscode.window.showWarningMessage(`Aegis: ${message}`)
  })
  diagnosticsProvider = new SecretsDiagnosticProvider(
    config,
    () => stage2Service.model(),
    (err) => log.error('stage-2 scoring failed; used the vendor rules only for this scan', err),
    (fsPath, text, finding, index) => suppressions.isSuppressed(fsPath, text, finding, index)
  )
  const provider = diagnosticsProvider
  const rescanOpen = (): void => {
    for (const document of vscode.workspace.textDocuments) void provider.scanDocument(document, { force: true })
  }
  // Inside the workspace, and at the repository root when only a subfolder is open.
  const fingerprintGlob = '{.aegis-baseline.json,.aegis/allowlist.json}'
  const outerRoots = new Set(
    (vscode.workspace.workspaceFolders ?? [])
      .map((f) => ({ folder: f.uri.fsPath, root: suppressionRootFor(path.join(f.uri.fsPath, 'x')) }))
      .filter((x) => x.root !== undefined && x.root !== x.folder)
      .map((x) => x.root as string)
  )
  const fingerprintWatchers = [
    vscode.workspace.createFileSystemWatcher(`**/${fingerprintGlob}`),
    ...[...outerRoots].map((root) =>
      vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), fingerprintGlob))
    ),
  ]
  const report = (err: unknown): void => {
    log.error('command failed', err)
    void vscode.window.showErrorMessage(`Aegis: ${notificationText((err as Error).message)}`)
  }
  const firstFolder = (): string | undefined => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  /**
   * Git obeys settings stored in the repository (`include.path` can even name a
   * network share), so nothing that runs git starts before the folder is trusted.
   */
  const trusted = (): boolean => {
    if (vscode.workspace.isTrusted) return true
    void vscode.window
      .showWarningMessage('Aegis: trust this folder first. This command runs git, and git follows settings stored in the folder.', 'Manage Trust')
      .then((choice) => choice && vscode.commands.executeCommand('workbench.trust.manage'))
    return false
  }
  const history = vscode.window.createOutputChannel('Aegis History')

  context.subscriptions.push(
    log,
    history,
    ...fingerprintWatchers.flatMap((w) => [w, w.onDidChange(rescanOpen), w.onDidCreate(rescanOpen), w.onDidDelete(rescanOpen)]),
    vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, new SecretCodeActionProvider(), {
      providedCodeActionKinds: SecretCodeActionProvider.kinds,
    }),
    vscode.commands.registerCommand(MOVE_TO_ENV, async (uri: vscode.Uri, start: number, end: number) => {
      if (!trusted()) return
      try {
        const document = await vscode.workspace.openTextDocument(uri)
        const r = await moveToEnv(document, start, end)
        const ignore = r.gitignoreUpdated ? ' and added .env to .gitignore' : ''
        void vscode.window.showInformationMessage(
          `Aegis: moved the value to ${r.name} in .env${ignore}. If it was ever committed, rotate the credential: it stays in git history.`
        )
      } catch (err) {
        report(err)
      }
    }),
    ...(['baseline', 'allowlist'] as const).map((kind) =>
      vscode.commands.registerCommand(
        kind === 'baseline' ? ADD_TO_BASELINE : ALLOW_EVERYWHERE,
        async (uri: vscode.Uri, start: number, end: number, ruleId: string | null) => {
          try {
            const document = await vscode.workspace.openTextDocument(uri)
            await suppress(kind, suppressions, document, start, end, ruleId)
            await provider.scanDocument(document, { force: true })
          } catch (err) {
            report(err)
          }
        }
      )
    ),
    vscode.commands.registerCommand('aegis.scanWorkspace', async () => {
      try {
        const r = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Aegis: scanning workspace', cancellable: true },
          (progress, token) => scanWorkspace(provider, progress, token)
        )
        void vscode.window.showInformationMessage(`Aegis: ${scanSummary(r)}`)
      } catch (err) {
        report(err)
      }
    }),
    vscode.commands.registerCommand('aegis.scanHistory', async () => {
      const folder = firstFolder()
      if (!folder) return void vscode.window.showWarningMessage('Aegis: open a folder to scan its git history.')
      if (!trusted()) return
      try {
        const model = await stage2Service.model()
        const r = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Aegis: scanning git history', cancellable: true },
          (progress, token) => scanGitHistory(folder, model, progress, token)
        )
        history.clear()
        if (r.cancelled) return void vscode.window.showInformationMessage('Aegis: history scan cancelled.')
        history.appendLine(`${r.findings} findings in ${r.commits} commits (each secret at the oldest commit that added it)`)
        if (r.notes.length > 0) history.appendLine(`Not everything was checked: ${r.notes.join(', ')}`)
        for (const line of r.lines) history.appendLine(line)
        history.show(true)
      } catch (err) {
        report(err)
      }
    }),
    vscode.commands.registerCommand('aegis.installHook', async () => {
      const folder = firstFolder()
      if (!folder) return void vscode.window.showWarningMessage('Aegis: open a folder first.')
      if (!trusted()) return
      try {
        void vscode.window.showInformationMessage(`Aegis: ${await installPreCommitHook(folder)}`)
      } catch (err) {
        report(err)
      }
    }),
    vscode.commands.registerCommand('aegis.uninstallHook', async () => {
      const folder = firstFolder()
      if (!folder || !trusted()) return
      try {
        void vscode.window.showInformationMessage(`Aegis: ${await uninstallPreCommitHook(folder)}`)
      } catch (err) {
        report(err)
      }
    }),
    vscode.commands.registerCommand('aegis.verifyOfflineMode', () => verifyOfflineMode(guard, baseDir)),
    vscode.commands.registerCommand('aegis.downloadModels', () => afterInstall(downloadModels(guard, baseDir, config, log))),
    vscode.commands.registerCommand('aegis.installModelFromFolder', () => afterInstall(installModelFromFolder(baseDir, log))),
    config.onDidChange(() => {
      stage2Service.refresh()
      // Thresholds or stage-2 toggled: rescan every open document, not only the visible ones.
      for (const document of vscode.workspace.textDocuments) void diagnosticsProvider?.scanDocument(document, { force: true })
    }),
    diagnosticsProvider,
    vscode.languages.registerHoverProvider({ scheme: 'file' }, new SecretsHoverProvider(diagnosticsProvider)),
    vscode.workspace.onDidOpenTextDocument((document) => void diagnosticsProvider?.scanDocument(document)),
    vscode.workspace.onDidSaveTextDocument((document) => void diagnosticsProvider?.scanDocument(document)),
    vscode.workspace.onDidCloseTextDocument((document) => void diagnosticsProvider?.documentClosed(document.uri)),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) void diagnosticsProvider?.scanDocument(editor.document)
    })
  )

  for (const editor of vscode.window.visibleTextEditors) void diagnosticsProvider.scanDocument(editor.document)

  const activationMs = performance.now() - started
  log.info(`activated in ${activationMs.toFixed(1)} ms`)
  return { activationMs, guard, search }
}

export async function deactivate(): Promise<void> {
  statusBar?.dispose()
  diagnosticsProvider?.dispose()
  await Promise.all([stage2?.dispose(), search?.dispose()])
}

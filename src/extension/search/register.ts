/** Connects semantic search to VS Code: the view, its commands, file events and settings. */
import * as path from 'node:path'
import * as vscode from 'vscode'
import { embeddingModel, embeddingModelPaths, modelDirectory, verifyModel, type EgressGuard } from '../../net'
import { EMBEDDING_DIM } from '../../search/model'
import type { ConfigService } from '../config'
import type { Logger } from '../log'
import { downloadModels, summarize } from '../models'
import { SearchController, type Folder, type SearchDeps } from './controller'
import { SEARCH_VIEW, SearchViewProvider } from './view'

const MAX_PREFILL = 120

/** Paths whose changes never matter to the index. */
const IGNORED = /(^|\/)(\.git|node_modules)(\/|$)/

export function watchFolder(folder: Folder, changed: (rel: string) => void): vscode.Disposable {
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(folder.path), '**/*'))
  const report = (uri: vscode.Uri): void => {
    const rel = path.relative(folder.path, uri.fsPath).split(path.sep).join('/')
    if (rel !== '' && !rel.startsWith('../') && !IGNORED.test(rel)) changed(rel)
  }
  const subscriptions = [watcher.onDidChange(report), watcher.onDidCreate(report), watcher.onDidDelete(report), watcher]
  return { dispose: () => subscriptions.forEach((s) => s.dispose()) }
}

/** A short single-line selection is most likely what the user wants to look for. */
export function selectionAsQuery(editor: vscode.TextEditor | undefined): string | undefined {
  if (!editor || editor.selection.isEmpty) return undefined
  const text = editor.document.getText(editor.selection).trim()
  return text !== '' && text.length <= MAX_PREFILL && !/[\r\n]/.test(text) ? text : undefined
}

export function registerSearch(
  context: vscode.ExtensionContext,
  deps: { guard: EgressGuard; modelBaseDir: string; config: ConfigService; log: Logger }
): SearchController {
  const { guard, modelBaseDir, config, log } = deps
  const model = embeddingModel()
  const searchDeps: SearchDeps = {
    folders: () =>
      (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => ({ name: f.name, path: f.uri.fsPath })),
    settings: () => config.get().search,
    trusted: () => vscode.workspace.isTrusted,
    model: {
      id: model.id,
      dim: EMBEDDING_DIM,
      paths: embeddingModelPaths(modelBaseDir),
      megabytes: (model.files.reduce((s, f) => s + f.size, 0) / (1024 * 1024)).toFixed(0),
      host: new URL(model.files[0].url).host,
      check: async () => summarize(await verifyModel(model, modelDirectory(modelBaseDir, model.id))),
      download: () => downloadModels(guard, modelBaseDir, config, log),
    },
    storageDir: context.storageUri?.fsPath,
    files: {
      searchWorker: context.asAbsolutePath(path.join('out', 'workers', 'search.worker.js')),
      embedWorker: context.asAbsolutePath(path.join('out', 'workers', 'inference.worker.js')),
      wasmDir: context.asAbsolutePath(path.join('out', 'wasm')),
    },
    log,
    watch: watchFolder,
  }
  const controller = new SearchController(searchDeps)
  const view = new SearchViewProvider(
    context.extensionUri,
    controller,
    {
      openFolder: (): Thenable<unknown> => vscode.commands.executeCommand('workbench.action.files.openFolder'),
      installFromFolder: (): Thenable<unknown> => vscode.commands.executeCommand('aegis.installModelFromFolder'),
      trust: (): Thenable<unknown> => vscode.commands.executeCommand('workbench.trust.manage'),
      enable: (): Thenable<void> => vscode.workspace.getConfiguration('aegis').update('search.enabled', true, vscode.ConfigurationTarget.Workspace),
    },
    log
  )
  const restart = (): void => {
    controller.restart().catch((err) => log.error('could not restart search', err))
  }
  let settings = JSON.stringify(config.get().search)
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SEARCH_VIEW, view),
    vscode.commands.registerCommand('aegis.semanticSearch', () => view.focus(selectionAsQuery(vscode.window.activeTextEditor))),
    vscode.commands.registerCommand('aegis.rebuildSearchIndex', async () => {
      await view.focus()
      await controller.rebuild()
    }),
    config.onDidChange((c) => {
      const next = JSON.stringify(c.search)
      if (next === settings) return
      settings = next
      if (controller.active || controller.state.kind === 'disabled') restart()
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      if (controller.state.kind === 'untrusted') restart()
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (controller.active || controller.state.kind === 'noFolder') restart()
    })
  )
  return controller
}

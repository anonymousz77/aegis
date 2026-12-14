/**
 * The search view in the Aegis sidebar. The page is sandboxed: no network, only
 * its own script and stylesheet, and it can only open results it was given.
 */
import { randomBytes } from 'node:crypto'
import * as path from 'node:path'
import * as vscode from 'vscode'
import type { FolderHit, SearchController } from './controller'
import { parseFromView, type FromView, type ToView, type ViewAction, type ViewHit, type ViewState } from './protocol'

export const SEARCH_VIEW = 'aegis.searchView'

export interface PageParts {
  cspSource: string
  nonce: string
  script: string
  style: string
}

export function searchPage(p: PageParts): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${p.cspSource}; script-src 'nonce-${p.nonce}'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${p.style}">
<title>Aegis Search</title>
</head>
<body>
<div class="field" role="search">
<input id="query" type="text" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="results" aria-label="Describe the code you are looking for" placeholder="What should the code do?" maxlength="500" spellcheck="false" autocomplete="off">
<div id="busy" class="busy" hidden></div>
</div>
<div id="status" class="status" role="status"></div>
<section id="notice" class="notice" aria-label="Search help" hidden></section>
<ul id="results" class="results" role="listbox" aria-label="Search results" hidden></ul>
<script nonce="${p.nonce}" src="${p.script}"></script>
</body>
</html>`
}

export function toViewHit(h: FolderHit, showFolder: boolean): ViewHit {
  return {
    symbol: h.symbol,
    file: h.file,
    folder: showFolder ? h.folder.name : null,
    startLine: h.startLine,
    endLine: h.endLine,
    previewLine: h.preview.startLine,
    preview: h.preview.lines,
  }
}

export interface ViewActions {
  openFolder: () => unknown
  /** Shows the editor's page for trusting the folder. */
  trust: () => unknown
  enable: () => unknown
}

export class SearchViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined
  private loaded = false
  private queued: ToView[] = []
  /** The results on screen, so the page can refer to them by position. */
  private results: { id: number; hits: FolderHit[] } = { id: -1, hits: [] }
  /** Counts page loads: VS Code throws a hidden page away, and a new one numbers its searches from the start. */
  private page = 0

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly controller: Pick<SearchController, 'state' | 'open' | 'search' | 'download' | 'restart' | 'cancelBuild' | 'onDidChangeState'>,
    private readonly actions: ViewActions,
    private readonly log: { error(m: string, err?: unknown): void }
  ) {
    controller.onDidChangeState((state) => this.postState(state))
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view
    this.loaded = false
    const uri = (...parts: string[]): vscode.Uri => vscode.Uri.joinPath(this.extensionUri, ...parts)
    view.webview.options = { enableScripts: true, localResourceRoots: [uri('media'), uri('out', 'webview')] }
    view.webview.onDidReceiveMessage((m: unknown) => {
      const message = parseFromView(m)
      if (message) this.receive(message).catch((err) => this.log.error('search view', err))
    })
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined
    })
    view.webview.html = searchPage({
      cspSource: view.webview.cspSource,
      nonce: randomBytes(16).toString('hex'),
      script: view.webview.asWebviewUri(uri('out', 'webview', 'search.js')).toString(),
      style: view.webview.asWebviewUri(uri('media', 'search.css')).toString(),
    })
    // Not left to the page: indexing must start even if it loads late or not at all.
    this.controller.open().catch((err) => this.log.error('search view', err))
  }

  /** Shows the view with the cursor in the field, optionally with a question in it. */
  async focus(query?: string): Promise<void> {
    await vscode.commands.executeCommand(`${SEARCH_VIEW}.focus`)
    this.post(query === undefined ? { type: 'focus' } : { type: 'focus', query })
  }

  private post(m: ToView): void {
    if (this.view && this.loaded) void this.view.webview.postMessage(m)
    else if (m.type !== 'state') this.queued.push(m)
  }

  private postState(state: ViewState): void {
    this.post({ type: 'state', state })
  }

  private async receive(m: FromView): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.loaded = true
        this.page++
        this.results = { id: -1, hits: [] }
        this.postState(this.controller.state)
        for (const queued of this.queued.splice(0)) this.post(queued)
        return this.controller.open()
      case 'search':
        return this.search(m.id, m.query)
      case 'open': {
        const hit = m.id === this.results.id ? this.results.hits[m.index] : undefined
        if (hit) await this.openHit(hit, m.beside, m.keepFocus)
        return
      }
      case 'action':
        return this.act(m.action)
    }
  }

  private async search(id: number, query: string): Promise<void> {
    const { page } = this
    try {
      const hits = await this.controller.search(query)
      if (page !== this.page || id < this.results.id) return // a newer answer is already on screen
      this.results = { id, hits }
      const several = new Set(hits.map((h) => h.folder.path)).size > 1
      this.post({ type: 'results', id, hits: hits.map((h) => toViewHit(h, several)) })
    } catch (err) {
      this.log.error('search failed', err)
      if (page === this.page) this.post({ type: 'searchFailed', id, message: (err as Error).message })
    }
  }

  private async openHit(hit: FolderHit, beside: boolean, keepFocus: boolean): Promise<void> {
    const at = new vscode.Position(hit.startLine - 1, 0)
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(hit.folder.path, hit.file)), {
      viewColumn: beside ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
      preserveFocus: keepFocus,
      preview: keepFocus,
      selection: new vscode.Range(at, at),
    })
  }

  private async act(action: ViewAction): Promise<void> {
    switch (action) {
      case 'download':
        return this.controller.download()
      case 'retry':
        return this.controller.restart()
      case 'cancel':
        return this.controller.cancelBuild()
      case 'openFolder':
        return void (await this.actions.openFolder())
      case 'trust':
        return void (await this.actions.trust())
      case 'enable':
        return void (await this.actions.enable())
    }
  }
}

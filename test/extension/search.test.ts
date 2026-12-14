import * as fs from 'node:fs'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as vscode from 'vscode'
import { GRAMMAR_NAMES } from '../../src/core/search/chunk'
import { poolSize, SearchController, type Folder, type FolderHit, type SearchDeps } from '../../src/extension/search/controller'
import { parseFromView, type FromView, type ToView, type ViewState } from '../../src/extension/search/protocol'
import { selectionAsQuery, watchFolder } from '../../src/extension/search/register'
import type { SearchService, SearchServiceOptions, SearchState } from '../../src/extension/search/service'
import { searchPage, SearchViewProvider } from '../../src/extension/search/view'
import { commands, Uri, window, workspace } from '../__mocks__/vscode'

const A: Folder = { name: 'api', path: '/w/api' }
const B: Folder = { name: 'web', path: '/w/web' }

class FakeService {
  state: SearchState = { kind: 'idle' }
  private listener: () => void = () => undefined
  readonly changed: string[] = []
  readonly dispose = vi.fn(async () => undefined)
  readonly cancelBuild = vi.fn()
  readonly build = vi.fn(async (_fresh?: boolean) => {
    this.to({ kind: 'ready', files: 10, chunks: 20 })
  })
  readonly search = vi.fn(async () => ({
    hits: [{ file: 'x.ts', startLine: 3, endLine: 4, symbol: 'f', kind: 'function', score: this.score, preview: { startLine: 3, lines: [] } }],
    durationMs: 1,
    files: 1,
    chunks: 1,
  }))
  constructor(
    readonly options: SearchServiceOptions,
    readonly score: number
  ) {}
  onDidChangeState(f: () => void): { dispose(): void } {
    this.listener = f
    return { dispose: () => undefined }
  }
  fileChanged(rel: string): void {
    this.changed.push(rel)
  }
  to(s: SearchState): void {
    this.state = s
    this.listener()
  }
}

interface Setup {
  controller: SearchController
  services: FakeService[]
  states: ViewState[]
  check: ReturnType<typeof vi.fn<SearchDeps['model']['check']>>
  download: ReturnType<typeof vi.fn<SearchDeps['model']['download']>>
  unwatch: ReturnType<typeof vi.fn>
  fire: (rel: string) => void
  settings: { enabled: boolean; exclude: string[]; maxChunks: number }
  folders: Folder[]
}

function setup(over: { folders?: Folder[]; storageDir?: string | null; trusted?: () => boolean } = {}): Setup {
  const services: FakeService[] = []
  const check = vi.fn<SearchDeps['model']['check']>(async () => 'verified')
  const download = vi.fn<SearchDeps['model']['download']>(async () => true)
  const unwatch = vi.fn()
  let fire: (rel: string) => void = () => undefined
  const settings = { enabled: true, exclude: ['docs'], maxChunks: 5000 }
  const folders = over.folders ?? [A]
  const controller = new SearchController({
    folders: (): Folder[] => folders,
    settings: (): typeof settings => settings,
    trusted: over.trusted ?? ((): boolean => true),
    model: {
      id: 'm1',
      dim: 384,
      paths: { onnxPath: 'o', tokenizerJsonPath: 't', tokenizerConfigPath: 'c' },
      megabytes: '23',
      host: 'models.example',
      check,
      download,
    },
    storageDir: over.storageDir === null ? undefined : (over.storageDir ?? '/storage'),
    files: { searchWorker: 's.js', embedWorker: 'e.js', wasmDir: 'wasm' },
    log: { info: (): void => undefined, warn: (): void => undefined },
    watch: (_f, changed): { dispose(): void } => {
      fire = changed
      return { dispose: unwatch }
    },
    createService: (o): SearchService => {
      const s = new FakeService(o, services.length + 1)
      services.push(s)
      return s as unknown as SearchService
    },
  })
  const states: ViewState[] = []
  controller.onDidChangeState((s) => states.push(s))
  return { controller, services, states, check, download, unwatch, fire: (rel) => fire(rel), settings, folders }
}

describe('SearchController', () => {
  it('starts nothing until opened, then one service per folder, once', async () => {
    const { controller, services } = setup({ folders: [A, B] })
    expect(services).toHaveLength(0)
    expect(controller.active).toBe(false)
    await Promise.all([controller.open(), controller.open()])
    await controller.open()
    expect(services.map((s) => s.options.workerData.root)).toEqual([A.path, B.path])
    const [a, b] = services.map((s) => s.options.workerData)
    expect(a.indexDir).not.toBe(b.indexDir)
    expect(a).toMatchObject({ modelId: 'm1', exclude: ['docs'], maxChunks: 5000, wasmDir: 'wasm' })
    expect(services.every((s) => s.build.mock.calls.length === 1)).toBe(true)
    expect(controller.state).toEqual({ kind: 'ready', files: 20, limited: false })
  })

  it('starts no worker, and so no git, until the folder is trusted', async () => {
    let trusted = false
    const s = setup({ trusted: () => trusted })
    await s.controller.open()
    await expect(s.controller.search('x')).resolves.toEqual([])
    await s.controller.rebuild()
    expect(s.controller.state).toEqual({ kind: 'untrusted' })
    expect(s.services).toHaveLength(0)
    trusted = true
    await s.controller.restart()
    expect(s.services).toHaveLength(1)
  })

  it('explains what is missing: folder, setting or model', async () => {
    const none = setup({ folders: [] })
    await none.controller.open()
    expect(none.controller.state).toEqual({ kind: 'noFolder' })
    const unsaved = setup({ storageDir: null })
    await unsaved.controller.open()
    expect(unsaved.controller.state).toEqual({ kind: 'noFolder' })

    const off = setup()
    off.settings.enabled = false
    await off.controller.open()
    expect(off.controller.state).toEqual({ kind: 'disabled' })
    expect(off.check).not.toHaveBeenCalled()

    const s = setup()
    s.check.mockResolvedValue('corrupt')
    await s.controller.open()
    expect(s.controller.state).toEqual({ kind: 'setup', megabytes: '23', host: 'models.example', damaged: true })
    expect(await s.controller.search('anything')).toEqual([])
    expect(s.services).toHaveLength(0)
  })

  it('goes back to the offer when the download is declined, and starts when it succeeds', async () => {
    const { controller, check, download, services, states } = setup()
    check.mockResolvedValue('missing')
    download.mockResolvedValueOnce(false)
    await controller.open()
    await controller.download()
    expect(states.map((s) => s.kind)).toEqual(['starting', 'setup', 'downloading', 'setup'])
    check.mockResolvedValue('verified')
    await controller.download()
    expect(services).toHaveLength(1)
    expect(controller.state.kind).toBe('ready')
  })

  it('merges results of several folders by score and passes file changes on', async () => {
    const { controller, services, fire } = setup({ folders: [A, B] })
    const hits = await controller.search('f', 1)
    expect(hits).toHaveLength(1)
    expect(hits[0].folder).toBe(B)
    fire('src/new.ts')
    expect(services[1].changed).toEqual(['src/new.ts'])
  })

  it('combines progress, shows a failure first, and can be restarted', async () => {
    const { controller, services, unwatch } = setup({ folders: [A, B] })
    await controller.open()
    services[0].to({ kind: 'indexing', progress: { phase: 'embedding', done: 1, total: 4 } })
    services[1].to({ kind: 'indexing', progress: { phase: 'embedding', done: 2, total: 6 } })
    expect(controller.state).toEqual({ kind: 'indexing', done: 3, total: 10 })
    controller.cancelBuild()
    expect(services[0].cancelBuild).toHaveBeenCalled()
    services[1].to({ kind: 'failed', reason: 'out of memory' })
    expect(controller.state).toEqual({ kind: 'failed', reason: 'out of memory' })
    await controller.restart()
    expect(services).toHaveLength(4)
    expect(services[0].dispose).toHaveBeenCalled()
    expect(unwatch).toHaveBeenCalledTimes(2)
    expect(controller.state.kind).toBe('ready')
    await controller.rebuild()
    expect(services[2].build).toHaveBeenLastCalledWith(true)
    await controller.dispose()
    await controller.open()
    expect(services).toHaveLength(4)
  })

  it('never runs two services on one index, however fast settings change', async () => {
    const t = setup()
    await t.controller.open()
    let closed: () => void = () => undefined
    t.services[0].dispose.mockImplementation(() => new Promise<undefined>((r) => (closed = (): void => r(undefined))))
    const restarts = [t.controller.restart(), t.controller.restart()]
    const search = t.controller.search('x')
    await new Promise((r) => setTimeout(r, 10))
    expect(t.services).toHaveLength(1) // the old one is still saving
    t.settings.exclude = ['changed']
    closed()
    await Promise.all([...restarts, search])
    expect(t.services).toHaveLength(2)
    expect(t.services[1].options.workerData.exclude).toEqual(['changed'])
  })

  it('starts nothing after it was disposed', async () => {
    const t = setup()
    const opening = t.controller.open()
    await Promise.all([t.controller.dispose(), opening])
    await t.controller.restart()
    expect(t.services.filter((s) => s.dispose.mock.calls.length === 0)).toHaveLength(0)
  })

  it('leaves the editor a core and divides workers between folders', () => {
    expect(poolSize(16, 1)).toBe(4)
    expect(poolSize(16, 3)).toBe(1)
    expect(poolSize(2, 1)).toBe(1)
    expect(poolSize(1, 1)).toBe(1)
  })
})

describe('parseFromView', () => {
  it('accepts only the messages the page may send', () => {
    const good: FromView[] = [
      { type: 'ready' },
      { type: 'search', id: 1, query: 'x' },
      { type: 'open', id: 1, index: 0, beside: true, keepFocus: false },
      { type: 'action', action: 'download' },
    ]
    for (const m of good) expect(parseFromView(m)).toEqual(m)
    for (const m of [null, 'ready', {}, { type: 'search', id: '1', query: 'x' }, { type: 'search', id: 1 }, { type: 'open', id: 1, index: -1 }, { type: 'open', id: 1, index: 0.5 }, { type: 'action', action: 'rm' }, { type: 'x' }]) {
      expect(parseFromView(m)).toBeNull()
    }
    expect(parseFromView({ type: 'search', id: 1, query: 'q'.repeat(9999) })).toMatchObject({ query: 'q'.repeat(500) })
  })
})

describe('SearchViewProvider', () => {
  const hit = (file: string, folder = A): FolderHit =>
    ({ file, folder, startLine: 7, endLine: 9, symbol: 'f', kind: 'function', score: 1, preview: { startLine: 8, lines: [{ text: 'x', marks: [] }] } }) as FolderHit
  let posted: ToView[]
  let send: (m: unknown) => Promise<void>
  let controller: { [K in 'open' | 'search' | 'download' | 'restart' | 'cancelBuild']: ReturnType<typeof vi.fn> } & {
    state: ViewState
    onDidChangeState: (f: (s: ViewState) => void) => { dispose(): void }
  }
  let provider: SearchViewProvider
  let view: { webview: { html: string; options: unknown } }
  const actions = { openFolder: vi.fn(), trust: vi.fn(), enable: vi.fn() }
  const log = { error: vi.fn() }

  beforeEach(() => {
    vi.clearAllMocks()
    posted = []
    let receive: (m: unknown) => void = () => undefined
    controller = {
      state: { kind: 'ready', files: 1, limited: false },
      open: vi.fn(async () => undefined),
      search: vi.fn(async () => [hit('src/a.ts')]),
      download: vi.fn(async () => undefined),
      restart: vi.fn(async () => undefined),
      cancelBuild: vi.fn(),
      onDidChangeState: (): { dispose(): void } => ({ dispose: (): void => undefined }),
    }
    provider = new SearchViewProvider(Uri.file('/ext') as unknown as vscode.Uri, controller as unknown as SearchController, actions, log)
    const webview = {
      html: '',
      options: {},
      cspSource: 'https://webview.test',
      asWebviewUri: (u: Uri): string => `https://webview.test${u.fsPath}`,
      onDidReceiveMessage: (f: (m: unknown) => void): unknown => (receive = f),
      postMessage: async (m: ToView): Promise<unknown> => posted.push(m),
    }
    view = { webview }
    provider.resolveWebviewView({ webview, onDidDispose: () => undefined } as unknown as vscode.WebviewView)
    send = async (m): Promise<void> => {
      receive(m)
      await new Promise((r) => setImmediate(r))
    }
  })

  it('serves a page that can load its own two files and nothing else', () => {
    const { html } = view.webview
    const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1]
    expect(csp).toMatch(/^default-src 'none'; style-src https:\/\/webview\.test; script-src 'nonce-[0-9a-f]{32}'$/)
    expect(html).not.toMatch(/\sstyle=|\son\w+=|<script(?![^>]*\snonce=)/)
    expect(html).toContain('https://webview.test/ext/out/webview/search.js')
    expect(searchPage({ cspSource: 'a', nonce: 'b', script: 'c', style: 'd' })).not.toContain('undefined')
  })

  it('opens search when the view is shown, whether or not its page ever loads', async () => {
    expect(controller.open).toHaveBeenCalledTimes(1)
    controller.open.mockRejectedValueOnce(new Error('no disk'))
    provider.resolveWebviewView({ webview: view.webview, onDidDispose: () => undefined } as unknown as vscode.WebviewView)
    await new Promise((r) => setImmediate(r))
    expect(log.error).toHaveBeenCalledWith('search view', expect.objectContaining({ message: 'no disk' }))
  })

  it('holds messages until the page is ready, then looks again whether search can start', async () => {
    await provider.focus('retry')
    expect(commands.executeCommand).toHaveBeenCalledWith('aegis.searchView.focus')
    expect(posted).toEqual([])
    await send({ type: 'ready' })
    expect(posted).toEqual([
      { type: 'state', state: controller.state },
      { type: 'focus', query: 'retry' },
    ])
    expect(controller.open).toHaveBeenCalledTimes(2)
  })

  it('answers searches and opens a result only by its position in the answer', async () => {
    await send({ type: 'ready' })
    await send({ type: 'search', id: 4, query: 'q' })
    expect(posted.at(-1)).toMatchObject({ type: 'results', id: 4, hits: [{ file: 'src/a.ts', folder: null, previewLine: 8 }] })
    await send({ type: 'open', id: 4, index: 0, beside: true, keepFocus: false })
    const [uri, options] = window.showTextDocument.mock.calls[0] as [Uri, { viewColumn: number; selection: { start: { line: number } } }]
    expect(uri.fsPath).toBe(path.join('/w/api', 'src/a.ts'))
    expect(options).toMatchObject({ viewColumn: -2, preserveFocus: false, preview: false, selection: { start: { line: 6 } } })
    await send({ type: 'open', id: 4, index: 5, beside: false, keepFocus: false })
    await send({ type: 'open', id: 3, index: 0, beside: false, keepFocus: false })
    expect(window.showTextDocument).toHaveBeenCalledOnce()
  })

  it('answers a page that was reloaded and counts its searches from the start again', async () => {
    await send({ type: 'ready' })
    await send({ type: 'search', id: 15, query: 'before' })
    let answer: (hits: FolderHit[]) => void = () => undefined
    controller.search.mockImplementationOnce(() => new Promise<FolderHit[]>((r) => (answer = r)))
    await send({ type: 'search', id: 16, query: 'slow' })
    await send({ type: 'ready' }) // hidden and shown again
    await send({ type: 'search', id: 1, query: 'after' })
    expect(posted.at(-1)).toMatchObject({ type: 'results', id: 1 })
    answer([hit('late.ts')])
    await new Promise((r) => setImmediate(r))
    expect(posted.at(-1)).toMatchObject({ type: 'results', id: 1 }) // the old page asked for that one
    await send({ type: 'search', id: 2, query: 'next' })
    expect(posted.at(-1)).toMatchObject({ type: 'results', id: 2 })
  })

  it('names folders only when results come from several, and reports failures in the page', async () => {
    await send({ type: 'ready' })
    controller.search.mockResolvedValueOnce([hit('a.ts', A), hit('b.ts', B)])
    await send({ type: 'search', id: 1, query: 'q' })
    expect(posted.at(-1)).toMatchObject({ hits: [{ folder: 'api' }, { folder: 'web' }] })
    controller.search.mockRejectedValueOnce(new Error('worker died'))
    await send({ type: 'search', id: 2, query: 'q' })
    expect(posted.at(-1)).toEqual({ type: 'searchFailed', id: 2, message: 'worker died' })
  })

  it('maps every button to its action and ignores anything else', async () => {
    for (const action of ['download', 'retry', 'cancel', 'openFolder', 'enable']) await send({ type: 'action', action })
    for (const f of [controller.download, controller.restart, controller.cancelBuild, actions.openFolder, actions.enable]) {
      expect(f).toHaveBeenCalledOnce()
    }
    await send({ type: 'action', action: 'format-disk' })
    expect(log.error).not.toHaveBeenCalled()
  })
})

describe('VS Code wiring', () => {
  it('reports changed files relative to their folder, without git and dependency noise', () => {
    const changed: string[] = []
    const root = path.resolve('/w/api')
    const sub = watchFolder({ name: 'api', path: root }, (rel) => changed.push(rel))
    const watcher = workspace.createFileSystemWatcher.mock.results.at(-1)?.value as { onDidCreate: { mock: { calls: [(u: Uri) => void][] } } }
    const fire = watcher.onDidCreate.mock.calls[0][0]
    for (const f of ['src/a.ts', '.git/index.lock', 'web/node_modules/x/i.js', '.gitignore']) fire(Uri.file(path.join(root, f)))
    expect(changed).toEqual(['src/a.ts', '.gitignore'])
    sub.dispose()
  })

  it('uses a short selection as the first question', () => {
    const editor = (text: string): vscode.TextEditor =>
      ({ selection: { isEmpty: text === '' }, document: { getText: () => text } }) as unknown as vscode.TextEditor
    expect(selectionAsQuery(undefined)).toBeUndefined()
    expect(selectionAsQuery(editor(''))).toBeUndefined()
    expect(selectionAsQuery(editor('  parseConfig '))).toBe('parseConfig')
    expect(selectionAsQuery(editor('a\nb'))).toBeUndefined()
    expect(selectionAsQuery(editor('x'.repeat(200)))).toBeUndefined()
  })

  it('ships every grammar the chunker can ask for', () => {
    const { GRAMMARS } = require('../../esbuild.js') as { GRAMMARS: string[] }
    expect([...GRAMMARS].sort()).toEqual([...GRAMMAR_NAMES].sort())
    const ignore = fs.readFileSync(path.join(__dirname, '../../.vscodeignore'), 'utf8')
    for (const f of ['out/workers/search.worker.js', 'out/workers/inference.worker.js', 'out/webview/search.js', 'out/wasm/**', 'media/**']) {
      expect(ignore).toContain(`!${f}`)
    }
  })
})

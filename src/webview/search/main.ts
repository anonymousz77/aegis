/**
 * The search view. Runs in VS Code's webview sandbox under a content security
 * policy without network access. File content only ever becomes text nodes.
 */
import type { FromView, ToView, ViewAction, ViewHit, ViewState } from '../../extension/search/protocol'

interface SavedState {
  query: string
}
declare function acquireVsCodeApi(): {
  postMessage(m: FromView): void
  getState(): SavedState | undefined
  setState(s: SavedState): void
}

const DEBOUNCE_MS = 120
/** Faster answers show no progress bar at all. */
const BUSY_AFTER_MS = 200
const MIN_QUERY = 2
const PAGE = 5
const EXAMPLES = ['retry a failed request', 'read settings from a file', 'check whether a user is allowed']

const vscode = acquireVsCodeApi()
const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const input = byId<HTMLInputElement>('query')
const busy = byId('busy')
const status = byId('status')
const notice = byId('notice')
const list = byId('results')

const mac = /Mac/.test(navigator.platform)
const number = new Intl.NumberFormat('en')

let state: ViewState = { kind: 'starting' }
let hits: ViewHit[] = []
let selected = -1
/** Id of the search whose results are on screen, and of the latest one sent. */
let shown = 0
let latest = 0
let answered = false
let failure: string | null = null
let debounce: ReturnType<typeof setTimeout> | undefined
let busyTimer: ReturnType<typeof setTimeout> | undefined
/** The current search is taking long enough to show progress. */
let slow = false

// ------------------------------------------------------------------ small DOM helpers

type Child = Node | string

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (className) e.className = className
  e.append(...children)
  return e
}

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', className, label)
  b.type = 'button'
  b.addEventListener('click', onClick)
  return b
}

const act = (action: ViewAction) => (): void => vscode.postMessage({ type: 'action', action })

// ------------------------------------------------------------------ results

const query = (): string => input.value.trim()
const searching = (): boolean => query().length >= MIN_QUERY

function codeLine(line: ViewHit['preview'][number], no: number): HTMLElement {
  const code = el('span', 'code')
  let at = 0
  for (const [start, end] of line.marks) {
    code.append(line.text.slice(at, start), el('mark', '', line.text.slice(start, end)))
    at = end
  }
  code.append(line.text.slice(at))
  const gutter = el('span', 'no', String(no))
  gutter.setAttribute('aria-hidden', 'true')
  return el('div', 'line', gutter, code)
}

function row(hit: ViewHit, i: number): HTMLElement {
  const slash = hit.file.lastIndexOf('/')
  const name = hit.file.slice(slash + 1)
  const dir = [hit.folder, slash > 0 ? hit.file.slice(0, slash) : ''].filter(Boolean).join('/')
  const range = hit.startLine === hit.endLine ? `${hit.startLine}` : `${hit.startLine}–${hit.endLine}`
  const title = el('span', hit.symbol ? 'title symbol' : 'title', hit.symbol ?? name)
  const where = el('div', 'where')
  if (hit.symbol) where.append(el('span', 'name', name))
  if (dir) where.append(el('span', 'dir', dir))
  const li = el('li', 'hit', el('div', 'head', title, el('span', 'range', range)))
  if (where.childNodes.length > 0) li.append(where)
  if (hit.preview.length > 0) {
    const preview = el('div', 'preview', ...hit.preview.map((l, n) => codeLine(l, hit.previewLine + n)))
    // An option is read out by its text: what it is and where, as shown, but not the lines of code.
    preview.setAttribute('aria-hidden', 'true')
    li.append(preview)
  }
  li.id = `hit-${i}`
  li.setAttribute('role', 'option')
  li.setAttribute('aria-selected', 'false')
  li.title = hit.file
  li.addEventListener('mousedown', (e) => e.preventDefault()) // keep the keyboard in the input
  li.addEventListener('click', (e) => {
    select(i)
    open(e.ctrlKey || e.metaKey, true)
  })
  li.addEventListener('dblclick', () => open(false, false))
  return li
}

function select(i: number): void {
  list.children[selected]?.setAttribute('aria-selected', 'false')
  selected = i
  const item = list.children[i]
  if (!item) return void input.removeAttribute('aria-activedescendant')
  item.setAttribute('aria-selected', 'true')
  input.setAttribute('aria-activedescendant', item.id)
  item.scrollIntoView({ block: 'nearest' })
}

function open(beside: boolean, keepFocus: boolean): void {
  if (selected >= 0) vscode.postMessage({ type: 'open', id: shown, index: selected, beside, keepFocus })
}

// ------------------------------------------------------------------ everything around the results

const plural = (n: number, one: string): string => `${number.format(n)} ${one}${n === 1 ? '' : 's'}`

function renderStatus(): void {
  status.replaceChildren()
  if (state.kind === 'indexing') {
    const text = state.total > 0 ? `Indexing ${number.format(state.done)} of ${plural(state.total, 'file')}` : 'Looking for changed files'
    status.append(el('span', '', text), button('Stop', 'link', act('cancel')))
  } else if (state.kind === 'starting') {
    status.append('Starting search')
  } else if (state.kind === 'downloading') {
    status.append('Downloading the search model')
  } else if (state.kind === 'ready') {
    if (searching() && answered && !failure) status.append(plural(hits.length, 'result'))
    else status.append(`${plural(state.files, 'file')} indexed`)
  }
  const share = state.kind === 'indexing' && state.total > 0 ? state.done / state.total : null
  busy.classList.toggle('determinate', share !== null)
  busy.style.setProperty('--share', String(share ?? 0))
  const waiting = state.kind === 'starting' || state.kind === 'downloading' || (state.kind === 'indexing' && share === null)
  busy.hidden = !(waiting || share !== null || slow)
}

function message(title: string, body: string, ...actions: HTMLElement[]): void {
  notice.replaceChildren(el('h2', '', title), el('p', '', body), ...(actions.length > 0 ? [el('div', 'actions', ...actions)] : []))
}

function renderNotice(): void {
  const s = state
  if (s.kind === 'noFolder') {
    message('Open a folder to search it', 'Aegis indexes the code in the folder you have open.', button('Open Folder', 'primary', act('openFolder')))
  } else if (s.kind === 'disabled') {
    message('Search is turned off', 'The setting aegis.search.enabled is off for this workspace.', button('Turn On Search', 'primary', act('enable')))
  } else if (s.kind === 'untrusted') {
    message(
      'Trust this folder to search it',
      'Aegis asks git which files to index, and git follows settings stored in the folder. Secret detection already works in the files you open.',
      button('Manage Trust', 'primary', act('trust'))
    )
  } else if (s.kind === 'setup') {
    message(
      s.damaged ? 'The search model is damaged' : 'Search needs a one-time download',
      `${s.damaged ? 'Its files no longer match their checksums and will be replaced. ' : ''}` +
        `A ${s.megabytes} MB language model from ${s.host}, checked against a fixed SHA-256 hash. ` +
        'After that, indexing and search work offline, and your code stays on this computer.',
      button(s.damaged ? 'Download Again' : 'Download Model', 'primary', act('download')),
      button('Install from Folder', 'link', act('installFromFolder'))
    )
  } else if (s.kind === 'failed') {
    message('Search stopped working', s.reason, button('Try Again', 'primary', act('retry')))
  } else if (failure && searching()) {
    message('This search failed', failure, button('Try Again', 'primary', () => send()))
  } else if (searching() && answered && hits.length === 0) {
    message(
      'No matching code',
      s.kind === 'indexing' ? 'Some files are not indexed yet. Results appear as indexing continues.' : 'Describe what the code does, or use a name that appears in it.'
    )
  } else if (!searching() && s.kind !== 'downloading') {
    const examples = EXAMPLES.map((text) =>
      button(text, 'link', () => {
        input.value = text
        input.focus()
        changed(0)
      })
    )
    notice.replaceChildren(
      el('h2', '', 'Describe the code you are looking for'),
      el('ul', 'examples', ...examples.map((b) => el('li', '', b))),
      el('p', 'keys', el('kbd', '', '↑'), ' ', el('kbd', '', '↓'), ' choose', el('span', 'gap'), el('kbd', '', 'Enter'), ' open', el('span', 'gap'), el('kbd', '', mac ? '⌘ Enter' : 'Ctrl Enter'), ' open beside')
    )
  } else notice.replaceChildren()
  if (s.kind === 'ready' && s.limited) {
    notice.append(el('p', 'limit', 'The index is full, so some files are missing from results. Raise aegis.search.maxChunks to include them.'))
  }
  notice.hidden = notice.childNodes.length === 0
}

const usable = (): boolean => state.kind === 'indexing' || state.kind === 'ready' || state.kind === 'starting'

function render(): void {
  input.disabled = !usable()
  const visible = usable() && searching() && !failure
  list.hidden = !visible || hits.length === 0
  input.setAttribute('aria-expanded', String(!list.hidden))
  renderStatus()
  renderNotice()
}

// ------------------------------------------------------------------ searching

function idle(): void {
  clearTimeout(busyTimer)
  busyTimer = undefined
  slow = false
}

function send(): void {
  clearTimeout(debounce)
  failure = null
  if (!searching()) {
    latest++ // answers on their way are for an older question
    hits = []
    answered = false
    select(-1)
    list.replaceChildren()
    idle()
    return render()
  }
  latest++
  vscode.postMessage({ type: 'search', id: latest, query: query() })
  busyTimer ??= setTimeout(() => {
    slow = true
    renderStatus()
  }, BUSY_AFTER_MS)
}

function changed(delay = DEBOUNCE_MS): void {
  vscode.setState({ query: input.value })
  clearTimeout(debounce)
  if (searching()) debounce = setTimeout(send, delay)
  else send()
}

input.addEventListener('input', () => changed())
input.addEventListener('keydown', (e) => {
  if (e.isComposing) return
  const last = hits.length - 1
  const moves: Record<string, number> = { ArrowDown: selected + 1, ArrowUp: selected - 1, PageDown: selected + PAGE, PageUp: selected - PAGE }
  if (e.key in moves && last >= 0 && !list.hidden) {
    e.preventDefault()
    select(Math.max(0, Math.min(last, moves[e.key])))
  } else if (e.key === 'Enter' && !list.hidden) {
    e.preventDefault()
    open(e.ctrlKey || e.metaKey, false)
  } else if (e.key === 'Escape' && input.value !== '') {
    e.preventDefault()
    input.value = ''
    changed()
  }
})

window.addEventListener('message', (e: MessageEvent<ToView>) => {
  const m = e.data
  if (m.type === 'state') {
    const finished = state.kind === 'indexing' && m.state.kind === 'ready'
    state = m.state
    if (finished && searching()) send() // the same question may have better answers now
    render()
  } else if (m.type === 'results') {
    if (m.id !== latest) return
    idle()
    shown = m.id
    hits = m.hits
    answered = true
    failure = null
    list.replaceChildren(...hits.map(row))
    selected = -1
    select(hits.length > 0 ? 0 : -1)
    render()
    list.scrollTop = 0
  } else if (m.type === 'searchFailed') {
    if (m.id !== latest) return
    idle()
    failure = m.message
    render()
  } else if (m.type === 'focus') {
    if (m.query !== undefined) {
      input.value = m.query
      changed(0)
    }
    input.focus()
    input.select()
  }
})

const saved = vscode.getState()
if (saved) {
  input.value = saved.query
  if (searching()) send()
}
render()
vscode.postMessage({ type: 'ready' })

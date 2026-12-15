/** The dashboard: the history of a person's scans, kept as counts, and the slot to add one more. */
import example from '../data/example-history.json'
import { busy, db, explain, greeting, loadProfile, requireUser, saveThemeChoices, tell } from './account'
import { mountChart } from './chart'
import { decode, latestPerProject, NotAReport, scannedAt, summarise, vendorTotals, type Saved, type Summary } from './report'
import { mountScanDeck } from './scan-deck'

const COLUMNS = 'id, label, tool_version, files, duration_ms, findings, commits, stage2, by_severity, by_source, by_vendor, cards, created_at'
const LARGEST = 200 * 1024 * 1024
const $ = <T extends HTMLElement>(sel: string): T => document.querySelector<T>(sel)!
const num = new Intl.NumberFormat()
const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const sameYear = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const otherYear = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
/** A date in the ledger: the year only when it is not this one. */
const stamp = (d: Date): string => (d.getFullYear() === new Date().getFullYear() ? sameYear : otherYear).format(d)
const plural = (n: number, one: string, many: string): string => `${num.format(n)} ${n === 1 ? one : many}`

function ago(iso: string, now = Date.now()): string {
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
  const s = (new Date(iso).getTime() - now) / 1000
  const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [['second', 60], ['minute', 60], ['hour', 24], ['day', 30], ['month', 12], ['year', Infinity]]
  let v = s
  for (const [unit, size] of steps) {
    if (Math.abs(v) < size) return rtf.format(Math.round(v), unit)
    v /= size
  }
  return rtf.format(Math.round(v), 'year')
}

const byTime = (a: Saved, b: Saved): number => a.created_at.localeCompare(b.created_at)

const state = {
  mine: [] as Saved[],
  showingExample: false,
  project: 'all',
  pending: null as (Summary & { created_at?: string }) | null,
  /** The scan on the needle; none: the latest. */
  picked: null as string | null,
}

const wait = $('#wait')
const fail = $('#fail')
const board = $('#board')
const history = $('#history')
// What the chart shows, oldest first: a column picked there goes on the needle below.
let charted: Saved[] = []
const scanDeck = mountScanDeck(pick)
const chart = mountChart($('#plot'), $('#tip'), (i) => {
  pick(i)
  const deck = $('#scan-deck')
  const box = deck.getBoundingClientRect()
  if (box.top > innerHeight * 0.6 || box.bottom < 0) deck.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
})

function pick(i: number): void {
  const r = charted[i]
  if (!r) return
  state.picked = r.id
  scanDeck.show(charted, i, state.showingExample)
}

const user = await requireUser()
saveThemeChoices(user)
const [profile, loaded] = await Promise.all([loadProfile(user).catch(() => null), db.from('reports').select(COLUMNS).order('created_at', { ascending: true })])
wait.remove()
if (loaded.error) {
  tell(fail, `${explain(loaded.error)} Reload the page to try again.`, 'error')
} else {
  state.mine = (loaded.data as Saved[]).sort(byTime)
  const name = profile?.display_name?.trim()
  $('#hello').textContent = name ? `${greeting()}, ${name}` : greeting()
  board.hidden = false
  render()
}

function shown(): Saved[] {
  return state.showingExample ? (example.reports as Saved[]) : state.mine
}

function render(fresh?: string): void {
  const all = shown()
  const labels = [...new Set([...all].reverse().map((r) => r.label))]
  if (state.project !== 'all' && !labels.includes(state.project)) state.project = 'all'
  const list = state.project === 'all' ? all : all.filter((r) => r.label === state.project)

  $('#first').hidden = state.mine.length > 0
  $('#example-offer').hidden = state.mine.length > 0 && !state.showingExample
  $('#example').textContent = state.showingExample ? 'Hide the example' : 'Show an example'
  $('#example-note').hidden = !state.showingExample
  writeStory(list)
  history.hidden = all.length === 0

  const datalist = $('#labels')
  datalist.replaceChildren(...state.mine.map((r) => r.label).filter((l, i, a) => a.indexOf(l) === i).map((l) => Object.assign(document.createElement('option'), { value: l })))
  if (!all.length) return

  const projects = $('#projects')
  projects.hidden = labels.length < 2
  projects.replaceChildren(
    ...['all', ...labels].map((l) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = l === 'all' ? 'All projects' : l
      b.setAttribute('aria-pressed', String(l === state.project))
      b.addEventListener('click', () => {
        state.project = l
        render()
        projects.querySelector<HTMLButtonElement>(`button[aria-pressed="true"]`)?.focus()
      })
      return b
    }),
  )

  chart.draw(list, fresh)
  charted = list
  const picked = list.findIndex((r) => r.id === (fresh ?? state.picked))
  scanDeck.show(list, picked >= 0 ? picked : list.length - 1, state.showingExample)
  const latest = latestPerProject(list)
  $('#vendors-title').textContent = state.project === 'all' && labels.length > 1 ? 'What the latest scan of each project found' : 'What the latest scan found'
  bars($('#vendors'), vendorTotals(latest).slice(0, 10), 'The latest scans found nothing.')
  const sources: Array<[string, number]> = [
    ['Vendor rules', 0],
    ['The model', 0],
    ['Entropy', 0],
  ]
  for (const r of latest) {
    sources[0][1] += r.by_source?.rule ?? 0
    sources[1][1] += r.by_source?.model ?? 0
    sources[2][1] += r.by_source?.entropy ?? 0
  }
  bars($('#sources'), sources, 'Nothing to tell apart yet.', true)
  ledger(list)
}

function writeStory(list: Saved[]): void {
  const story = $('#story')
  const latest = list.at(-1)
  if (!latest) {
    story.textContent = 'Nothing here yet. Add the report of a scan, and this page starts keeping its history: the counts, never the code.'
    return
  }
  const before = [...list].reverse().find((r) => r.label === latest.label && r.id !== latest.id)
  const lead = document.createElement('strong')
  lead.textContent = latest.label
  const s = latest.by_severity
  const what =
    latest.findings === 0
      ? ` no findings in ${plural(latest.files, 'file', 'files')}.`
      : ` ${plural(latest.findings, 'finding', 'findings')} in ${plural(latest.files, 'file', 'files')}${s.high ? `, ${num.format(s.high)} of them high` : ''}.`
  const parts: Array<string | Node> = ['Latest scan of ', lead, `, ${ago(latest.created_at)}:${what}`]
  if (before) {
    const d = latest.findings - before.findings
    const trend = document.createElement('span')
    trend.className = 'trend'
    trend.dataset.way = d < 0 ? 'down' : d > 0 ? 'up' : 'same'
    trend.textContent = d < 0 ? `${num.format(-d)} fewer than the scan before` : d > 0 ? `${num.format(d)} more than the scan before` : 'As many as the scan before'
    parts.push(' ', trend)
  }
  story.replaceChildren(...parts)
}

function bars(list: HTMLElement, rows: Array<[string, number]>, none: string, keepZero = false): void {
  const kept = keepZero ? rows : rows.filter(([, n]) => n > 0)
  const max = Math.max(0, ...kept.map(([, n]) => n))
  if (!max) {
    const li = document.createElement('li')
    li.className = 'none'
    li.textContent = none
    list.replaceChildren(li)
    return
  }
  list.replaceChildren(
    ...kept.map(([name, n]) => {
      const li = document.createElement('li')
      const label = Object.assign(document.createElement('span'), { className: 'name', textContent: name })
      const bar = Object.assign(document.createElement('span'), { className: 'bar' })
      bar.style.width = `${(n / max) * 100}%`
      if (!n) bar.style.visibility = 'hidden'
      const count = Object.assign(document.createElement('span'), { className: 'n', textContent: num.format(n) })
      li.append(label, bar, count)
      return li
    }),
  )
}

function ledger(list: Saved[]): void {
  const body = $('#rows')
  body.replaceChildren(
    ...[...list].reverse().map((r) => {
      const tr = document.createElement('tr')
      // On a phone the row folds into two lines and each number carries its name (data-label, see the styles).
      const cell = (text: string, cls?: string, label?: string): HTMLTableCellElement => {
        const td = document.createElement('td')
        td.textContent = text
        if (cls) td.className = cls
        if (label) td.dataset.label = label
        return td
      }
      const when = document.createElement('th')
      when.scope = 'row'
      when.className = 'when'
      when.textContent = stamp(new Date(r.created_at))
      const s = r.by_severity
      tr.append(
        when,
        cell(r.label, 'label'),
        cell(num.format(r.files), 'num', 'files'),
        cell(num.format(r.findings), 'num', r.findings === 1 ? 'finding' : 'findings'),
        cell(num.format(s.high), 'num', 'high'),
        cell(num.format(s.medium), 'num', 'medium'),
        cell(num.format(s.low), 'num', 'low'),
        cell(r.tool_version || '–', 'ver', 'Aegis'),
      )
      const act = cell('', 'act')
      if (!state.showingExample) act.append(deleteButton(r, act))
      tr.append(act)
      return tr
    }),
  )
}

function deleteButton(r: Saved, cell: HTMLElement): HTMLButtonElement {
  const button = Object.assign(document.createElement('button'), { type: 'button', className: 'textbutton', textContent: 'Delete' })
  button.setAttribute('aria-label', `Delete the report of ${r.label} from ${day.format(new Date(r.created_at))}`)
  button.addEventListener('click', () => {
    const ask = Object.assign(document.createElement('span'), { className: 'confirm' })
    const yes = Object.assign(document.createElement('button'), { type: 'button', className: 'textbutton', textContent: 'Yes, delete' })
    const keep = Object.assign(document.createElement('button'), { type: 'button', className: 'textbutton', textContent: 'Keep' })
    ask.append(Object.assign(document.createElement('span'), { textContent: 'Delete this report?' }), yes, keep)
    cell.replaceChildren(ask)
    keep.focus()
    keep.addEventListener('click', () => {
      cell.replaceChildren(button)
      button.focus()
    })
    yes.addEventListener('click', async () => {
      yes.disabled = keep.disabled = true
      const { error } = await db.from('reports').delete().eq('id', r.id)
      const status = $('#ledger-status')
      if (error) {
        yes.disabled = keep.disabled = false
        return tell(status, explain(error), 'error')
      }
      state.mine = state.mine.filter((m) => m.id !== r.id)
      render()
      tell(status, `The report of ${r.label} from ${day.format(new Date(r.created_at))} is deleted.`, 'ok')
      ;(state.mine.length ? $('#ledger-caption') : $('#add-title')).focus()
    })
  })
  return button
}

/* ------------------------------------------------------------ adding a report */
const drop = $<HTMLLabelElement>('#drop')
const file = $<HTMLInputElement>('#file')
const preview = $<HTMLFormElement>('#preview')
const addStatus = $('#add-status')
const labelInput = $<HTMLInputElement>('#label')

async function take(f: File | undefined): Promise<void> {
  if (!f) return
  tell(addStatus, '', 'info')
  if (f.size > LARGEST) return tell(addStatus, 'This file is larger than 200 MB. Is it an Aegis JSON report?', 'error')
  try {
    const summary = summarise(decode(await f.arrayBuffer()))
    state.pending = { ...summary, created_at: scannedAt(f.lastModified) }
  } catch (e) {
    state.pending = null
    preview.hidden = true
    return tell(addStatus, e instanceof NotAReport ? e.message : 'This file could not be read.', 'error')
  }
  const p = state.pending
  $('#read').textContent = `Aegis ${p.tool_version || ''} scanned ${plural(p.files, 'file', 'files')}${p.commits !== null ? ` in ${plural(p.commits, 'commit', 'commits')}` : ''}${p.created_at ? `, ${ago(p.created_at)}` : ''}.`
  const counts = $('#counts')
  counts.replaceChildren(
    ...([['findings', p.findings], ['high', p.by_severity.high], ['medium', p.by_severity.medium], ['low', p.by_severity.low]] as const).map(([k, v]) => {
      const span = document.createElement('span')
      span.append(Object.assign(document.createElement('b'), { textContent: num.format(v) }), k)
      return span
    }),
  )
  labelInput.value = state.project !== 'all' && !state.showingExample ? state.project : (state.mine.at(-1)?.label ?? '')
  preview.hidden = false
  drop.hidden = true
  labelInput.focus()
}

function reset(): void {
  state.pending = null
  preview.hidden = true
  drop.hidden = false
  file.value = ''
  labelInput.removeAttribute('aria-invalid')
}

file.addEventListener('change', () => void take(file.files?.[0]))
drop.addEventListener('dragover', (e) => {
  e.preventDefault()
  drop.classList.add('over')
})
drop.addEventListener('dragleave', () => drop.classList.remove('over'))
drop.addEventListener('drop', (e) => {
  e.preventDefault()
  drop.classList.remove('over')
  void take(e.dataTransfer?.files?.[0])
})
$('#cancel').addEventListener('click', () => {
  reset()
  tell(addStatus, '', 'info')
  file.focus()
})

preview.addEventListener('submit', async (e) => {
  e.preventDefault()
  const p = state.pending
  if (!p) return
  const label = labelInput.value.replace(/\s+/g, ' ').trim()
  if (!label || label.length > 80) {
    labelInput.setAttribute('aria-invalid', 'true')
    labelInput.focus()
    return tell(addStatus, 'Project is needed: a name of up to 80 characters.', 'error')
  }
  labelInput.removeAttribute('aria-invalid')
  busy(preview, true, 'Saving…')
  const { data, error } = await db.from('reports').insert({ ...p, label }).select(COLUMNS).single()
  busy(preview, false)
  if (error || !data) return tell(addStatus, explain(error ?? { message: 'nothing came back' }), 'error')
  const saved = data as Saved
  state.mine = [...state.mine, saved].sort(byTime)
  state.showingExample = false
  state.project = label
  reset()
  render(saved.id)
  tell(addStatus, `Saved to ${label}. ${saved.findings === 0 ? 'No findings: well kept.' : `${plural(saved.findings, 'finding', 'findings')} to look at.`}`, 'ok')
})

$('#example').addEventListener('click', () => {
  state.showingExample = !state.showingExample
  state.project = 'all'
  render()
  if (state.showingExample) $('#example-note').focus()
})

$('#copy').addEventListener('click', async () => {
  const button = $<HTMLButtonElement>('#copy')
  try {
    await navigator.clipboard.writeText($('#cmd').textContent ?? '')
    button.textContent = 'Copied'
  } catch {
    getSelection()?.selectAllChildren($('#cmd'))
    button.textContent = 'Press Ctrl+C'
  }
  setTimeout(() => (button.textContent = 'Copy'), 2400)
})

/**
 * The dashboard's deck: the findings of one saved scan as cards on the needle, one card each, the
 * first 18 by severity. A card knows what the dashboard keeps of a finding (its severity, who found it
 * and the vendor), never where it is or what it says. Drawn in 3D where the start page can draw its
 * deck; elsewhere the same cards lie flat in the page. Touched, either kind opens the card's ticket.
 */
import { attachDeck, type Attached } from './deck-ui'
import type { DeckCard, Step } from './deck-protocol'
import { explain, kindOf, type About } from './explain'
import { explainList, type Explained } from './flat'
import { keptCards, CARDS_KEPT, SEVERITIES, type KeptCard, type Saved, type Severity } from './report'
import type { Entry } from './ticket'

const num = new Intl.NumberFormat()
const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const plural = (n: number, one: string, many: string): string => `${num.format(n)} ${n === 1 ? one : many}`
const WHO = { rule: 'a vendor rule', model: 'the model', entropy: 'entropy' } as const

/** A report saved before the cards were kept: as many cards as it had findings, by severity only. */
function bySeverity(r: Saved): Array<{ s: Severity; o: null; v: null }> {
  const out: Array<{ s: Severity; o: null; v: null }> = []
  for (const s of SEVERITIES) for (let i = 0; i < (r.by_severity?.[s] ?? 0) && out.length < CARDS_KEPT; i++) out.push({ s, o: null, v: null })
  return out
}

export function entriesOf(r: Saved): Entry[] {
  const kept: Array<KeptCard | { s: Severity; o: null; v: null }> = r.findings > 0 ? keptCards(r) : []
  const cards = kept.length || r.findings === 0 ? kept : bySeverity(r)
  return cards.map((c, i) => {
    const about: About = { kind: c.v, severity: c.s, source: c.o, falls: c.s !== 'low', probability: null }
    const e = explain(about)
    const card: DeckCard = {
      marks: null,
      falls: about.falls,
      spine: `Finding ${i + 1}`,
      title: e.spine,
      top: `finding ${i + 1} of ${num.format(r.findings)}`,
      token: '••••••••',
      pending: 'looks like a key',
      detail: c.o ? `${c.s}, found by ${WHO[c.o]}` : `${c.s} severity`,
    }
    return { card, about, where: `Finding ${i + 1} of ${num.format(r.findings)}, ${c.s} severity`, token: null }
  })
}

/** What each step says about this scan. Every number comes from the saved report. */
export function textsOf(r: Saved, shown: number, example: boolean): string[] {
  const s = r.by_severity ?? { high: 0, medium: 0, low: 0 }
  const falls = (s.high ?? 0) + (s.medium ?? 0)
  const low = s.low ?? 0
  const kinds = Object.entries(r.by_vendor ?? {})
    .filter(([name, n]) => n > 0 && name !== 'Other')
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => `${kindOf({ kind: name, source: name.startsWith('Random-looking') ? 'entropy' : 'rule' }).title}: ${num.format(n)}`)
  const kept = keptCards(r).length > 0
  return [
    `${r.label}, ${day.format(new Date(r.created_at))}: ${plural(r.findings, 'finding', 'findings')} in ${plural(r.files, 'file', 'files')}${shown < r.findings ? `. The first ${num.format(shown)} by severity are on the needle` : ', one card each'}.`,
    kept
      ? `Each card says what Aegis took it for. ${kinds.slice(0, 3).join('; ')}${kinds.length > 3 ? `; and ${kinds.length - 3} more kinds` : ''}.`
      : 'This report was saved before the dashboard kept what each finding is: its cards know only their severity.',
    falls === 0
      ? `Lift the needle: nothing falls. ${low === 1 ? 'The one finding is' : `All ${num.format(low)} findings are`} listed with low severity, below every warning.`
      : `Lift the needle and the ${falls === 1 ? 'one finding' : `${num.format(falls)} findings`} with high or medium severity fall out${low ? `; the ${num.format(low)} listed with low severity stay` : ''}. Touch a card to read what it is and what to do.`,
    `${example ? 'This example is saved nowhere. For your own reports, this' : 'This'} page keeps what is printed on these cards and the counts above. The files, the lines and the strings themselves stay in your report file.`,
  ]
}

/** The flat cards, built as the start page builds its own (CardView.astro), without the punched edge. */
function flatCard(entry: Entry): HTMLLIElement {
  const li = document.createElement('li')
  li.classList.toggle('falls', entry.card.falls)
  const card = document.createElement('div')
  card.className = 'card'
  const hang = document.createElement('span')
  hang.className = 'hang'
  hang.setAttribute('aria-hidden', 'true')
  const where = Object.assign(document.createElement('p'), { className: 'where', textContent: entry.card.top })
  const token = Object.assign(document.createElement('p'), { className: 'token', textContent: entry.card.token })
  token.setAttribute('aria-hidden', 'true')
  const verdict = Object.assign(document.createElement('p'), { className: 'verdict' })
  verdict.append(Object.assign(document.createElement('strong'), { textContent: entry.card.title }), Object.assign(document.createElement('span'), { textContent: entry.card.detail }))
  card.append(hang, where, token, verdict)
  li.append(card)
  return li
}

export interface ScanDeck {
  /** Shows one scan of the list: the deck deals its cards. */
  show(reports: readonly Saved[], index: number, example: boolean): void
}

export function mountScanDeck(onPick: (index: number) => void): ScanDeck {
  const $ = <T extends HTMLElement>(sel: string): T => document.querySelector<T>(sel)!
  const section = $('#scan-deck')
  const figure = $('#dash-deck')
  const flat = $<HTMLUListElement>('#flat-deck')
  const clean = $('#clean-scan')
  const which = $('#which')
  const older = $<HTMLButtonElement>('#older')
  const newer = $<HTMLButtonElement>('#newer')
  const root = document.documentElement
  // The dashboard draws where the start page could; a browser that failed there gets flat cards here.
  let drawn = root.classList.contains('gl') && !root.classList.contains('deck-still')
  let attached: Promise<Attached> | null = null
  let explained: Explained | null = null
  let list: readonly Saved[] = []
  let at = -1

  older.addEventListener('click', () => at > 0 && onPick(at - 1))
  newer.addEventListener('click', () => at < list.length - 1 && onPick(at + 1))

  function lieFlat(entries: Entry[]): void {
    figure.hidden = true
    flat.hidden = false
    flat.replaceChildren(...entries.map(flatCard))
    flat.classList.remove('sorting')
    void flat.offsetWidth // restarts the animation
    flat.classList.add('sorting')
    if (explained) explained.update(entries)
    else explained = explainList(flat, entries)
  }

  function deal(entries: Entry[], texts: string[], label: string): void {
    if (!drawn) return lieFlat(entries)
    figure.hidden = false
    flat.hidden = true
    if (!attached) {
      attached = attachDeck(figure, entries, texts, {
        label,
        fallback() {
          // No drawing here after all: the same cards, flat.
          drawn = false
          lieFlat(current())
        },
      })
      // The words of the first step before the deck is ready.
      void attached.then((a) => a.show(Number(figure.dataset.step) as Step))
      figure.querySelector<HTMLElement>('.say')!.textContent = texts[0]
    } else void attached.then((a) => (drawn ? a.deal(entries, texts, label) : lieFlat(entries)))
  }
  const current = (): Entry[] => (list[at] ? entriesOf(list[at]) : [])

  return {
    show(reports, index, example) {
      list = reports
      at = index
      const r = reports[index]
      section.hidden = !r
      if (!r) return
      which.textContent = `${r.label}, ${day.format(new Date(r.created_at))}`
      older.disabled = index <= 0
      newer.disabled = index >= reports.length - 1
      const entries = entriesOf(r)
      clean.hidden = entries.length > 0
      if (!entries.length) {
        figure.hidden = true
        flat.hidden = true
        clean.textContent = `Nothing on the needle: Aegis found nothing in ${plural(r.files, 'file', 'files')} of this scan.`
        return
      }
      clean.hidden = true
      deal(entries, textsOf(r, entries.length, example), `The deck of the scan of ${r.label}`)
    },
  }
}

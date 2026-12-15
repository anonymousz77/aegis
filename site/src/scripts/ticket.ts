/**
 * The ticket of a card: a slip of the same stock that says what the string is, what it can do or why
 * it is harmless, and what to do. The 3D deck and the flat cards open the same one.
 *
 * Text from a visitor or a report only ever goes into it as text, never as markup.
 */
import { POSITIONS } from '../engine/positions'
import type { Card } from '../engine/sort'
import type { DeckCard } from './deck-protocol'
import { explain, UNKNOWN_VENDOR, type About } from './explain'
import { verdict } from './words'

/** A card: what is drawn, what is known about it, and where it was found if that is known. */
export interface Entry {
  card: DeckCard
  about: About
  /** As "line 4"; null where it is not kept. */
  where: string | null
  token: string | null
}

/** A card of the page's own sort, as the deck draws it and as its ticket describes it. */
export function entryOf(card: Card): Entry {
  const words = verdict(card)
  return {
    card: {
      marks: card.marks,
      falls: card.falls,
      spine: `Line ${card.line}`,
      title: words.title,
      top: `line ${card.line}`,
      token: words.token,
      pending: 'looks like a key',
      detail: words.detail,
    },
    about: {
      kind: card.kind ?? (card.source === 'model' ? UNKNOWN_VENDOR : null),
      severity: card.severity,
      source: card.source ?? null,
      falls: card.falls,
      probability: card.probability,
      looks: card.looks,
      marks: card.marks,
      name: card.name,
    },
    where: `line ${card.line}`,
    token: words.token,
  }
}

const SVG = 'http://www.w3.org/2000/svg'
export function icon(paths: string[]): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of paths) {
    const path = document.createElementNS(SVG, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}
export const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

export interface Ticket {
  el: HTMLElement
  shut: HTMLButtonElement
  fill(entry: Entry): void
  hide(): void
  readonly open: boolean
}

/** Not a modal: what it is about stays in reach. The cross or Esc puts it away (the caller listens). */
export function makeTicket(id: string, extra = ''): Ticket {
  const el = make('section', `inspect ${extra}`.trim())
  el.hidden = true
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-modal', 'false')
  el.setAttribute('aria-labelledby', id)
  const shut = make('button', 'shut')
  shut.type = 'button'
  shut.setAttribute('aria-label', 'Put the card back')
  shut.append(icon(['M5 5l10 10', 'M15 5L5 15']))
  const chip = make('p', 'chip')
  const title = make('h3')
  title.id = id
  const at = make('p', 'at')
  const where = make('span', 'where')
  const token = make('code', 'token')
  at.append(where, token)
  const what = make('p', 'what')
  const why = make('p', 'why')
  const todo = make('p', 'todo')
  const todoText = make('span')
  todo.append(make('strong', undefined, 'What to do: '), todoText)
  const edge = make('ul', 'edge')
  edge.setAttribute('aria-label', 'Punched along its edge, open is yes')
  const holes = POSITIONS.map((p) => {
    const li = make('li')
    const said = make('span', 'sr')
    li.append(make('i'), make('span', undefined, p.label), said)
    edge.append(li)
    return { li, said }
  })
  el.append(shut, chip, title, at, what, why, todo, edge)

  return {
    el,
    shut,
    get open() {
      return !el.hidden
    },
    fill(entry: Entry) {
      const e = explain(entry.about)
      el.dataset.tone = e.tone
      chip.textContent = e.chip
      title.textContent = e.title
      at.hidden = !entry.where && !entry.token
      where.textContent = entry.where ?? ''
      token.textContent = entry.token ?? ''
      token.hidden = !entry.token
      what.textContent = e.what
      why.textContent = e.why
      todo.hidden = !e.todo
      todoText.textContent = e.todo ?? ''
      const marks = entry.about.marks
      edge.hidden = !marks
      holes.forEach(({ li, said }, i) => {
        li.classList.toggle('open', !!marks?.[i])
        said.textContent = marks?.[i] ? ': yes' : ': no'
      })
      el.hidden = false
    },
    hide() {
      el.hidden = true
    },
  }
}

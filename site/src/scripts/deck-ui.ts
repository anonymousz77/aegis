/**
 * Everything around a 3D deck that is not drawing: the step buttons and what they say, the ticket that
 * opens when a card is touched, the sound switch, the keyboard, and what shows where the deck cannot
 * be drawn. The start page and the dashboard use it with their own cards and words.
 */
import { clink, soundSwitch, wake } from './clink'
import { mountDeck, type DeckHandle } from './deck3d'
import { MOST, type Step } from './deck-protocol'
import { explain } from './explain'
import { make, makeTicket, type Entry } from './ticket'

export type { Entry } from './ticket'
export { entryOf } from './ticket'

export interface Attached {
  /** The deck is drawn and answers. */
  readonly live: boolean
  /** New cards and the words for each step; the deck starts over at the first step. */
  deal(entries: Entry[], texts: string[], label?: string): void
  show(step: Step): void
}

interface Options {
  /** What shows where the deck is not drawn; `failed` when drawing was tried here and did not work. */
  fallback(failed: boolean): void
  /** Do not try to draw. */
  skip?: boolean
  /** Called with each new step. */
  onStep?(step: Step): void
  /** What the stage is called for screen readers, before "Use the arrow keys…". */
  label?: string
}

/** At most MOST cards: every one that falls first, then the rest, each group in its own order. */
export function fewest<T extends { about: { falls: boolean } }>(entries: T[]): T[] {
  if (entries.length <= MOST) return entries
  const keep = new Set([...entries.filter((e) => e.about.falls), ...entries.filter((e) => !e.about.falls)].slice(0, MOST))
  return entries.filter((e) => keep.has(e))
}

export async function attachDeck(figure: HTMLElement, first: Entry[], firstTexts: string[], options: Options): Promise<Attached> {
  const stage = figure.querySelector<HTMLElement>('.stage')!
  const say = figure.querySelector<HTMLElement>('.say')!
  const buttons = [...figure.querySelectorAll<HTMLButtonElement>('.steps [data-step]')]
  const tools = figure.querySelector<HTMLElement>('.tools')
  let entries = first
  let texts = firstTexts
  let deck: DeckHandle | null = null
  let live = false
  let chosen = false
  // New cards are on their way to the worker: the drawn deck still holds the old ones.
  let pending = false
  let label = options.label ?? 'The deck'

  function show(step: Step): void {
    figure.dataset.step = String(step)
    say.textContent = texts[step] ?? ''
    for (const b of buttons) b.setAttribute('aria-pressed', String(Number(b.dataset.step) === step))
    options.onStep?.(step)
  }

  const ticket = makeTicket(`${figure.id || 'deck'}-card`, 'on-deck')
  figure.append(ticket.el)
  // What the keyboard picks is read out; the ticket itself can be reached with Tab.
  const heard = make('p', 'sr')
  heard.setAttribute('aria-live', 'polite')
  figure.append(heard)

  let open: number | null = null
  function fill(index: number, x: number): void {
    const entry = entries[index]
    if (!entry) return close()
    open = index
    // Away from the card: on the other half of the stage.
    ticket.el.dataset.side = x < 0 ? 'right' : 'left'
    ticket.fill(entry)
  }
  function close(): void {
    open = null
    ticket.hide()
  }
  function pick(index: number | null, strike: boolean, x = 0): void {
    if (index === null) {
      close()
      deck?.select(null, false)
      return
    }
    if (strike) clink(entries[index]?.about.falls ?? false)
    fill(index, x)
  }
  ticket.shut.addEventListener('click', () => {
    pick(null, false)
    stage.focus()
  })
  // Esc puts the card back while the focus is on the deck, its ticket, or nowhere in particular.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || open === null) return
    const at = document.activeElement
    if (at && at !== document.body && !figure.contains(at)) return
    e.preventDefault()
    pick(null, false)
    if (live) stage.focus({ preventScroll: true })
  })

  // The keyboard walks the cards: the arrows pick the next one, Home and End the first and the last.
  const name = (): void => stage.setAttribute('aria-label', `${label}. Use the arrow keys to pick up a card and read about it.`)
  stage.addEventListener('keydown', (e) => {
    if (!live || pending || !entries.length) return
    const n = entries.length
    const now = open ?? -1
    const forward = e.key === 'ArrowRight' || e.key === 'ArrowDown'
    const back = e.key === 'ArrowLeft' || e.key === 'ArrowUp'
    if (!forward && !back && e.key !== 'Home' && e.key !== 'End') return
    e.preventDefault()
    const index = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : forward ? (now + 1) % n : now <= 0 ? n - 1 : now - 1
    deck?.select(index, true)
    pick(index, true, 0)
    const said = explain(entries[index].about)
    heard.textContent = `Card ${index + 1} of ${n}: ${said.title}. ${said.chip.replace(' · ', ', ')}.`
  })

  // The steps answer from the first paint. A step picked while the deck is being set up is shown in
  // words at once and in the drawing as soon as it is ready.
  for (const b of buttons) {
    b.addEventListener('click', () => {
      chosen = true
      const step = Number(b.dataset.step) as Step
      if (deck && live && !pending) deck.go(step)
      else show(step)
    })
  }

  const handle: Attached = {
    get live() {
      return live
    },
    deal(next: Entry[], nextTexts: string[], nextLabel?: string) {
      entries = next
      texts = nextTexts
      if (nextLabel) label = nextLabel
      if (live) name()
      chosen = false
      close()
      heard.textContent = ''
      show(0)
      if (deck && live) {
        pending = true
        deck.deal(next.map((e) => e.card))
      }
    },
    show,
  }

  if (options.skip) {
    options.fallback(false)
    return handle
  }
  deck = await mountDeck(
    figure,
    entries.map((e) => e.card),
    {
      onStep: show,
      onLost() {
        live = false
        for (const a of ['tabindex', 'role', 'aria-label']) stage.removeAttribute(a)
        close()
        tools?.querySelector('.sound')?.remove()
        options.fallback(true)
      },
      onPoint(index, press, x) {
        if (pending) return
        if (press) return pick(index, true, x)
        stage.classList.toggle('over', index !== null)
      },
      onPress() {
        wake()
        // A hand on the deck puts the keyboard there too: the arrows go on from the touched card.
        stage.focus({ preventScroll: true })
      },
      onDealt() {
        pending = false
        // A step picked while the cards were on their way is drawn now; otherwise they are sorted once.
        if (chosen) deck?.go(Number(figure.dataset.step) as Step)
        else deck?.replay()
      },
    },
  )
  if (!deck) {
    options.fallback(true)
    return handle
  }
  live = true
  // Only a deck that answers can be walked with the keyboard.
  stage.tabIndex = 0
  stage.setAttribute('role', 'group')
  name()
  tools?.append(soundSwitch())
  if (chosen) deck.go(Number(figure.dataset.step) as Step)
  return handle
}

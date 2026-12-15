/**
 * The deck in three dimensions: strings as edge-notched cards on a steel needle. Four steps, each with
 * its own view: the cards are found, punched, sorted and kept offline. The flat list in the page stays
 * the content; this only draws it.
 *
 * Everything is drawn by a worker on a canvas handed over to it (deck-worker.ts), so the page stays
 * responsive while the graphics of the browser start. This side only passes on what is printed on the
 * cards, the colours, the size of the stage and the hand of the visitor: a drag turns the deck, a
 * click picks the card under it. Without a worker that can draw, the page decides what shows instead
 * (deck-ui.ts).
 */
import type { Colours, DeckCard, FromDeck, Step, ToDeck } from './deck-protocol'

function css(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}
const colours = (): Colours => ({
  undecided: css('--canary'),
  harmless: css('--green-pale'),
  credential: css('--salmon'),
  ink: css('--ink'),
  steel: css('--steel'),
  steelLight: css('--steel-light'),
})

export interface DeckEvents {
  /** A step was shown, by the visitor or by the sort that plays once. */
  onStep(step: Step): void
  /** Drawing stopped after it had started: the canvas is gone. */
  onLost(): void
  /** The card under the hand (or none): pressed, or only hovered. `x` is where it shows, -1 to 1. */
  onPoint(index: number | null, press: boolean, x: number): void
  /** A press on the stage, inside the click itself: the moment a sound may start. */
  onPress(): void
  /** New cards are on the needle. */
  onDealt(): void
}

export interface DeckHandle {
  go(step: Step): void
  deal(cards: DeckCard[]): void
  select(index: number | null, strike: boolean): void
  /** Plays the sort once more when the deck is in view, as for the first cards. */
  replay(): void
}

/** A move of the hand shorter than this is a click, not a drag. */
const SLOP = 6

/** Draws the deck; null when this browser cannot. */
export async function mountDeck(root: HTMLElement, cards: DeckCard[], events: DeckEvents): Promise<DeckHandle | null> {
  const stage = root.querySelector<HTMLElement>('.stage')!
  const canvas = document.createElement('canvas')
  if (!('transferControlToOffscreen' in canvas)) return null
  canvas.setAttribute('aria-hidden', 'true')
  stage.append(canvas)

  let worker: Worker
  try {
    worker = new Worker(new URL('./deck-worker.ts', import.meta.url), { type: 'module' })
  } catch {
    canvas.remove()
    return null
  }
  let lost = false
  const send = (message: ToDeck, transfer: Transferable[] = []): void => {
    if (!lost) worker.postMessage(message, transfer)
  }
  const ready = new Promise<boolean>((resolve) => {
    worker.onmessage = (event: MessageEvent<FromDeck>) => resolve(event.data.type === 'ready')
    worker.onerror = () => resolve(false)
    // A worker that never answers is treated like one that cannot draw.
    setTimeout(() => resolve(false), 20_000)
  })

  const still = matchMedia('(prefers-reduced-motion: reduce)').matches
  const ratio = (): number => Math.min(devicePixelRatio, 2)
  const offscreen = canvas.transferControlToOffscreen()
  // The size of the stage is read once the page has laid itself out, not in the middle of it.
  await new Promise((resolve) => requestAnimationFrame(resolve))
  const { width, height } = stage.getBoundingClientRect()
  send({ type: 'init', canvas: offscreen, width, height, ratio: ratio(), cards, colours: colours(), still }, [offscreen])

  if (!(await ready)) {
    worker.terminate()
    canvas.remove()
    return null
  }
  canvas.classList.add('drawn')
  const lose = (): void => {
    if (lost) return
    lost = true
    worker.terminate()
    canvas.remove()
    events.onLost()
  }
  worker.onmessage = (event: MessageEvent<FromDeck>) => {
    const m = event.data
    if (m.type === 'fail') lose()
    else if (m.type === 'pointed') events.onPoint(m.index, m.press, m.x)
    else if (m.type === 'dealt') events.onDealt()
  }
  worker.onerror = lose

  // The sort plays by itself once, until the visitor takes over.
  let auto = true
  function go(step: Step): void {
    if (lost) return
    send({ type: 'step', step })
    events.onStep(step)
  }

  new ResizeObserver(() => {
    const box = stage.getBoundingClientRect()
    root.style.setProperty('--stage-h', `${Math.round(box.height)}px`)
    send({ type: 'size', width: box.width, height: box.height, ratio: ratio() })
  }).observe(stage)

  new MutationObserver(() => send({ type: 'colours', colours: colours() })).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  })

  // Where on the stage the hand is, as the worker measures it: -1 to 1 both ways, up is positive.
  const at = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const box = stage.getBoundingClientRect()
    return { x: ((e.clientX - box.left) / box.width) * 2 - 1, y: -((e.clientY - box.top) / box.height) * 2 + 1 }
  }
  const press = (e: { clientX: number; clientY: number }): void => {
    auto = false
    events.onPress()
    send({ type: 'point', ...at(e), press: true })
  }

  if (!matchMedia('(pointer: coarse)').matches) {
    let down: [number, number] | null = null
    let last: [number, number] | null = null
    let dragged = false
    stage.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      stage.setPointerCapture(e.pointerId)
      down = last = [e.clientX, e.clientY]
      dragged = false
    })
    // The hand over the deck, at most once a frame: the card under it leans out a little.
    let hover: { clientX: number; clientY: number } | null = null
    const point = (): void => {
      if (hover) send({ type: 'point', ...at(hover), press: false })
      hover = null
    }
    stage.addEventListener('pointermove', (e) => {
      if (!down || !last) {
        if (!hover) requestAnimationFrame(point)
        hover = { clientX: e.clientX, clientY: e.clientY }
        return
      }
      if (!dragged && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < SLOP) return
      if (!dragged) {
        dragged = true
        auto = false
        send({ type: 'hold', on: true })
      }
      const tall = stage.clientHeight || 1
      send({ type: 'turn', dx: (e.clientX - last[0]) / tall, dy: (e.clientY - last[1]) / tall })
      last = [e.clientX, e.clientY]
    })
    const release = (e: PointerEvent): void => {
      if (!down) return
      const click = !dragged && e.type === 'pointerup'
      down = last = null
      if (dragged) send({ type: 'hold', on: false })
      if (click) press(e)
    }
    stage.addEventListener('pointerup', release)
    stage.addEventListener('pointercancel', release)
    stage.addEventListener('lostpointercapture', release)
    stage.addEventListener('pointerleave', () => send({ type: 'point', x: 9, y: 9, press: false }))
  } else {
    // On touch screens a finger on the deck scrolls the page; a tap picks a card, the step buttons turn it.
    stage.addEventListener('click', press)
  }

  // The one moment of motion: when half of the deck can be seen, it is punched and sorted, once.
  new IntersectionObserver(([entry]) => send({ type: 'visible', on: entry.isIntersecting })).observe(stage)
  let seen: IntersectionObserver | null = null
  let timers: number[] = []
  const watch = (): void => {
    seen?.disconnect()
    for (const t of timers) clearTimeout(t)
    timers = []
    seen = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return
        seen?.disconnect()
        if (!auto) return
        if (still) go(2)
        else {
          timers = [window.setTimeout(() => auto && go(1), 900), window.setTimeout(() => auto && go(2), 3600)]
        }
      },
      { threshold: 0.5 },
    )
    seen.observe(stage)
  }
  watch()

  return {
    go(next: Step) {
      auto = false
      go(next)
    },
    deal(next: DeckCard[]) {
      // Nothing plays by itself while the new cards are on their way: replay() starts it again for them.
      auto = false
      seen?.disconnect()
      for (const t of timers) clearTimeout(t)
      timers = []
      send({ type: 'deal', cards: next })
    },
    select(index: number | null, strike: boolean) {
      send({ type: 'select', index, strike })
    },
    replay() {
      auto = true
      watch()
    },
  }
}

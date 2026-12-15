import type { Card, Sorted } from '../engine/sort'
import { soundSwitch } from './clink'
import { explainList, type Explained } from './flat'
import { seal } from './seal'
import { entryOf } from './ticket'
import { verdict } from './words'

const form = document.querySelector<HTMLFormElement>('#demo')!
const text = form.querySelector('textarea')!
const button = form.querySelector('button')!
const status = form.querySelector<HTMLElement>('[role=status]')!
const list = form.querySelector<HTMLUListElement>('.needle')!
const blank = form.querySelector('template')!
const more = form.querySelector<HTMLElement>('.more')!
const toDeck = form.querySelector<HTMLButtonElement>('.to-deck')!
let explained: Explained | null = null
let last: Card[] = []

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** Everything from the visitor's text goes in as text, never as markup. */
function element(card: Card): Node {
  const li = blank.content.cloneNode(true) as DocumentFragment
  const put = (selector: string, value: string): void => void (li.querySelector(selector)!.textContent = value)
  const { token, title, detail } = verdict(card)
  put('.where', `line ${card.line}`)
  put('.token', token)
  put('.verdict strong', title)
  put('.verdict span', detail)
  li.querySelectorAll('.marks i').forEach((mark, i) => mark.classList.toggle('open', card.marks[i]))
  li.querySelector('li')!.classList.toggle('falls', card.falls)
  return li
}

interface Engine {
  prepare(): Promise<unknown>
  sort(text: string, file: string): Promise<Sorted>
}
const SHOWN = 200

/** Loaded once: after `seal` the page may not even import this again. */
let engine: Engine | null = null

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  button.disabled = true
  status.textContent = 'Loading the scanner…'
  try {
    // Built by scripts/build-engine.mjs; a plain script of this site, so the policy allows it.
    engine ??= (await import(/* @vite-ignore */ new URL('/engine/detector.js', location.href).href)) as Engine
    await engine.prepare()
    await seal() // the text is not read before the page is closed
    const { cards, notScored } = await engine.sort(text.value, 'pasted.txt')
    const real = cards.filter((c) => c.falls).length
    list.classList.remove('sorting')
    // What falls must be seen, so it goes first when there are more cards than fit.
    const shown = cards.length <= SHOWN ? cards : [...cards.filter((c) => c.falls), ...cards.filter((c) => !c.falls)].slice(0, SHOWN)
    list.replaceChildren(...shown.map(element))
    // Each card opens its ticket; touched, it rings unless the sound is off.
    if (explained) explained.update(shown.map(entryOf))
    else {
      explained = explainList(list, shown.map(entryOf))
      more.append(soundSwitch())
    }
    void list.offsetWidth // restarts the animation
    list.classList.add('sorting')
    last = cards
    // The deck at the top of the page takes these cards too, where it is drawn.
    more.hidden = cards.length === 0
    toDeck.hidden = document.documentElement.dataset.deck !== 'live'
    status.textContent =
      cards.length === 0
        ? 'Nothing in this text looks like a key.'
        : `${plural(cards.length, 'string looks', 'strings look')} like a key. ${real === 0 ? 'None is.' : `${real} ${real === 1 ? 'is' : 'are'}.`}`
    if (cards.length > SHOWN) status.textContent += ` The cards show ${SHOWN} of them.`
    if (notScored > 0) status.textContent += ` ${notScored} more were over the limit and not checked.`
  } catch {
    status.textContent = 'The scanner did not load. Check your connection, reload the page and try again.'
  } finally {
    button.disabled = false
  }
})

toDeck.addEventListener('click', () => document.dispatchEvent(new CustomEvent('aegis:deal', { detail: last })))

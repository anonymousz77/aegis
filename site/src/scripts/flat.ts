/**
 * The flat cards on a needle in the page can be picked up too: each gets a button over it that opens
 * the same ticket as the 3D deck, under the card, or along the foot of a narrow screen.
 */
import { clink } from './clink'
import { makeTicket, type Entry } from './ticket'

let made = 0

export interface Explained {
  /** New cards in the list: buttons for each, and the ticket put away. */
  update(entries: Entry[]): void
}

export function explainList(list: HTMLUListElement, entries: Entry[]): Explained {
  const ticket = makeTicket(`flat-card-${++made}`, 'on-list')
  list.after(ticket.el)
  let current = entries
  let open: HTMLButtonElement | null = null

  function close(): void {
    ticket.hide()
    open?.setAttribute('aria-expanded', 'false')
    open = null
  }
  function place(button: HTMLButtonElement): void {
    const card = button.closest<HTMLElement>('.card')!.getBoundingClientRect()
    const parent = (ticket.el.offsetParent ?? document.body).getBoundingClientRect()
    const width = ticket.el.offsetWidth
    const left = Math.min(Math.max(card.left - parent.left, 0), Math.max(0, parent.width - width))
    ticket.el.style.left = `${Math.round(left)}px`
    ticket.el.style.top = `${Math.round(card.bottom - parent.top + 10)}px`
  }
  function pick(button: HTMLButtonElement, index: number): void {
    if (open === button) return close()
    const entry = current[index]
    if (!entry) return
    open?.setAttribute('aria-expanded', 'false')
    open = button
    button.setAttribute('aria-expanded', 'true')
    clink(entry.about.falls)
    ticket.fill(entry)
    place(button)
  }
  ticket.shut.addEventListener('click', () => {
    const back = open
    close()
    back?.focus()
  })
  ticket.el.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    const back = open
    close()
    back?.focus()
  })
  list.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && open) {
      const back = open
      close()
      back.focus()
    }
  })
  addEventListener('resize', () => open && place(open))

  function update(next: Entry[]): void {
    close()
    current = next
    list.querySelectorAll<HTMLElement>(':scope > li').forEach((li, i) => {
      const entry = next[i]
      if (!entry) return
      li.querySelector('.card .pick')?.remove()
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'pick'
      button.setAttribute('aria-haspopup', 'dialog')
      button.setAttribute('aria-expanded', 'false')
      button.setAttribute('aria-label', `Read about the card of ${entry.where ?? `card ${i + 1}`}: ${entry.card.title}`)
      button.addEventListener('click', () => pick(button, i))
      li.querySelector('.card')!.append(button)
    })
  }
  update(entries)
  return { update }
}

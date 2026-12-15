/**
 * Findings per scan as stacked columns: high on the baseline, then medium, then low. Drawn as SVG at
 * the width of its box, so text never scales; a tooltip follows the pointer, the arrow keys move it.
 */
import { SEVERITIES, type Saved } from './report'

const NS = 'http://www.w3.org/2000/svg'
const HEIGHT = 260
const M = { top: 22, right: 8, bottom: 34, left: 40 }
const GAP = 2

const el = <K extends keyof SVGElementTagNameMap>(name: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] => {
  const node = document.createElementNS(NS, name)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  return node
}

function niceMax(n: number): number {
  if (n <= 4) return 4
  const step = 10 ** Math.floor(Math.log10(n))
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * step >= n) return m * step
  return 10 * step
}

/** A rectangle whose top corners are rounded: the data end of a column. */
function capped(x: number, y: number, w: number, h: number, r: number): string {
  const q = Math.min(r, w / 2, h)
  return `M${x},${y + h}V${y + q}Q${x},${y} ${x + q},${y}H${x + w - q}Q${x + w},${y} ${x + w},${y + q}V${y + h}Z`
}

const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const full = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const num = new Intl.NumberFormat()

export interface ChartHandle {
  draw(reports: readonly Saved[], fresh?: string): void
}

/** `onPick` hears a click on a column, or Enter or Space on the one shown. */
export function mountChart(plot: HTMLElement, tip: HTMLElement, onPick?: (index: number) => void): ChartHandle {
  let reports: readonly Saved[] = []
  let active = -1
  let width = 0
  let freshId: string | undefined

  plot.tabIndex = 0
  plot.setAttribute('role', 'group')

  const show = (i: number): void => {
    active = i
    for (const c of plot.querySelectorAll('.col')) c.classList.toggle('on', Number((c as SVGElement).dataset.i) === i)
    const r = reports[i]
    const col = plot.querySelector<SVGGElement>(`.col[data-i="${i}"]`)
    if (!r || !col) return hide()
    const s = r.by_severity
    tip.replaceChildren()
    const title = document.createElement('strong')
    title.textContent = r.label
    const when = document.createElement('span')
    when.textContent = full.format(new Date(r.created_at))
    const dl = document.createElement('dl')
    for (const [k, v] of [['Findings', r.findings], ['High', s.high], ['Medium', s.medium], ['Low', s.low], ['Files', r.files]] as const) {
      const dt = document.createElement('dt')
      dt.textContent = k
      const dd = document.createElement('dd')
      dd.textContent = num.format(v ?? 0)
      dl.append(dt, dd)
    }
    tip.append(title, when, dl)
    tip.hidden = false
    const x = Number(col.dataset.x)
    const top = Number(col.dataset.top)
    const half = tip.offsetWidth / 2
    tip.style.left = `${Math.min(Math.max(x, half), plot.clientWidth - half)}px`
    tip.style.top = `${top}px`
  }
  const hide = (): void => {
    tip.hidden = true
    active = -1
    for (const c of plot.querySelectorAll('.col.on')) c.classList.remove('on')
  }

  plot.addEventListener('pointerleave', hide)
  plot.addEventListener('blur', hide)
  plot.addEventListener('focus', () => show(active >= 0 ? active : reports.length - 1))
  plot.addEventListener('keydown', (e) => {
    if (!reports.length) return
    const moves: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }
    if (e.key === 'Escape') return hide()
    if ((e.key === 'Enter' || e.key === ' ') && active >= 0 && onPick) {
      e.preventDefault()
      return onPick(active)
    }
    if (!(e.key in moves)) return
    e.preventDefault()
    const at = active < 0 ? reports.length - 1 : active
    show(Math.min(reports.length - 1, Math.max(0, at + moves[e.key])))
  })

  const render = (): void => {
    width = plot.clientWidth
    plot.querySelector('svg')?.remove()
    if (!reports.length || width < 10) return
    const n = reports.length
    const plotW = width - M.left - M.right
    const plotH = HEIGHT - M.top - M.bottom
    const max = niceMax(Math.max(...reports.map((r) => r.findings)))
    const y = (v: number): number => M.top + plotH - (v / max) * plotH
    const band = plotW / n
    const barW = Math.max(3, Math.min(44, band * 0.62))

    const svg = el('svg', { width, height: HEIGHT, viewBox: `0 0 ${width} ${HEIGHT}`, 'aria-hidden': 'true' })
    const grid = el('g', { class: 'grid' })
    for (let i = 0; i <= 4; i += 1) {
      const v = (max / 4) * i
      const gy = y(v)
      grid.append(el('line', { x1: M.left, x2: width - M.right, y1: gy, y2: gy }))
      const t = el('text', { x: M.left - 8, y: gy + 4, 'text-anchor': 'end' })
      t.textContent = num.format(v)
      grid.append(t)
    }
    svg.append(grid)

    const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 72))))
    let shown = ''
    reports.forEach((r, i) => {
      const cx = M.left + band * i + band / 2
      const x = cx - barW / 2
      const col = el('g', { class: 'col', 'data-i': i, 'data-x': cx })
      col.append(el('rect', { class: 'hit', x: M.left + band * i, y: M.top, width: band, height: plotH }))
      let base = y(0)
      const parts = SEVERITIES.map((s) => [s, r.by_severity?.[s] ?? 0] as const).filter(([, v]) => v > 0)
      parts.forEach(([s, v], k) => {
        const h = Math.max(1, y(0) - y(v) - (k ? GAP : 0))
        const top = base - (k ? GAP : 0) - h
        const last = k === parts.length - 1
        const shape = last ? el('path', { d: capped(x, top, barW, h, 4), class: s }) : el('rect', { x, y: top, width: barW, height: h, class: s })
        col.append(shape)
        base = top
      })
      // A clean scan is a closed hole on the baseline, as on the cards: nothing fell through.
      const R = 6
      if (!parts.length) {
        col.append(el('circle', { class: 'clean', cx, cy: y(0) - R - 1, r: R }))
        base = y(0) - 2 * R - 2
      }
      col.dataset.top = String(base)
      if (r.id === freshId) col.classList.add('fresh')
      // Under each column its day; a second scan on the same day shows its time instead.
      const when = new Date(r.created_at)
      const key = day.format(when)
      if (i % every === 0) {
        const t = el('text', { x: cx, y: HEIGHT - 12, 'text-anchor': 'middle' })
        t.textContent = key === shown ? clock.format(when) : key
        col.append(t)
        shown = key
      }
      // Every column says its total, where there is room for the number.
      if (band >= 26 || i === n - 1) {
        const total = el('text', { x: cx, y: base - 7, 'text-anchor': 'middle', class: 'total' })
        total.textContent = num.format(r.findings)
        col.append(total)
      }
      col.addEventListener('pointerenter', () => show(i))
      if (onPick) col.addEventListener('click', () => onPick(i))
      svg.append(col)
    })
    const axis = el('g', { class: 'axis' })
    axis.append(el('line', { x1: M.left, x2: width - M.right, y1: y(0), y2: y(0) }))
    svg.append(axis)
    plot.prepend(svg)
    if (active >= 0) show(Math.min(active, n - 1))
  }

  new ResizeObserver(() => {
    if (plot.clientWidth !== width) render()
  }).observe(plot)

  return {
    draw(next, fresh) {
      reports = next
      freshId = fresh
      active = -1
      tip.hidden = true
      const last = next.at(-1)
      plot.setAttribute(
        'aria-label',
        last ? `Findings per scan, ${next.length} scans. Latest: ${last.findings} findings. Arrow keys move between scans.` : 'No scans yet',
      )
      render()
    },
  }
}

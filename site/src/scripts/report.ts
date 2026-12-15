/**
 * Reads the JSON report of `aegis scan --format json` and keeps only counts, and for the deck what each
 * of the first findings was (its severity, who found it and the vendor). File names, lines, previews
 * and fingerprints stay in the browser: nothing but the summary below is ever sent.
 */
export type Severity = 'high' | 'medium' | 'low'
export const SEVERITIES: readonly Severity[] = ['high', 'medium', 'low']
export type Stage2 = 'native' | 'wasm' | 'off'
export type Source = 'rule' | 'model' | 'entropy'

/** One finding as the dashboard keeps it: severity, who found it, the vendor. Nothing that locates it. */
export interface KeptCard {
  s: Severity
  o: Source
  v: string
}

/** Most findings kept as cards: as many as the deck holds. */
export const CARDS_KEPT = 18

export interface Summary {
  tool_version: string
  files: number
  duration_ms: number
  findings: number
  commits: number | null
  stage2: Stage2
  by_severity: Record<Severity, number>
  by_source: Record<string, number>
  by_vendor: Record<string, number>
  /** The first findings by severity, high first, in the order of the report. */
  cards: KeptCard[]
}

/** A report as the account keeps it. Reports saved before the cards were kept have none. */
export interface Saved extends Omit<Summary, 'cards'> {
  cards?: KeptCard[] | null
  id: string
  label: string
  created_at: string
}

export class NotAReport extends Error {}

// --output writes UTF-8 on every system; a shell redirect in Windows PowerShell 5.1 would write UTF-16.
export const COMMAND = 'aegis scan . --format json --output aegis-report.json'
const MAKE = `Make one with: ${COMMAND}`
const VENDORS_KEPT = 30
const SOURCES: readonly Source[] = ['rule', 'model', 'entropy']

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), 2_000_000_000) : null)

/** A vendor name fit to keep: printable, single-spaced, at most 40 characters. */
export function vendorName(v: unknown): string {
  if (typeof v !== 'string') return 'Unknown'
  // eslint-disable-next-line no-control-regex
  // Cut by characters, not UTF-16 units: half a character is refused by the database, so is a lone one.
  const clean = Array.from(v.replace(/[\u0000-\u001f\u007f-\u009f]|\p{Cs}/gu, '').replace(/\s+/g, ' ').trim())
    .slice(0, 40)
    .join('')
    .trim()
  return clean || 'Unknown'
}

/** The text of a report file in whatever encoding its byte-order mark names; UTF-8 without one. */
export function decode(bytes: ArrayBuffer): string {
  const head = new Uint8Array(bytes, 0, Math.min(3, bytes.byteLength))
  const encoding = head[0] === 0xff && head[1] === 0xfe ? 'utf-16le' : head[0] === 0xfe && head[1] === 0xff ? 'utf-16be' : 'utf-8'
  // The decoder drops the mark itself.
  return new TextDecoder(encoding).decode(bytes)
}

export function summarise(text: string): Summary {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new NotAReport(`This file is not JSON. ${MAKE}`)
  }
  if (!isObject(data) || !isObject(data.tool) || data.tool.name !== 'aegis') {
    throw new NotAReport(`This is not an Aegis report. ${MAKE}`)
  }
  const { stats, findings } = data
  const files = isObject(stats) ? count(stats.files) : null
  if (!isObject(stats) || files === null || !Array.isArray(findings)) {
    throw new NotAReport(`This Aegis report is incomplete: it has no file count or no list of findings. ${MAKE}`)
  }

  const by_severity: Record<Severity, number> = { high: 0, medium: 0, low: 0 }
  const by_source: Record<string, number> = { rule: 0, model: 0, entropy: 0 }
  const vendors = new Map<string, number>()
  const all: KeptCard[] = []
  for (const f of findings) {
    if (!isObject(f)) continue
    const severity = SEVERITIES.includes(f.severity as Severity) ? (f.severity as Severity) : 'low'
    by_severity[severity] += 1
    const source = SOURCES.includes(f.source as Source) ? (f.source as Source) : 'rule'
    by_source[source] += 1
    const vendor = vendorName(f.vendor)
    vendors.set(vendor, (vendors.get(vendor) ?? 0) + 1)
    all.push({ s: severity, o: source, v: vendor })
  }
  // Sorting is stable: within a severity, the order of the report.
  const cards = all.sort((a, b) => SEVERITIES.indexOf(a.s) - SEVERITIES.indexOf(b.s)).slice(0, CARDS_KEPT)

  const ranked = [...vendors].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const by_vendor: Record<string, number> = {}
  for (const [name, n] of ranked.slice(0, VENDORS_KEPT)) by_vendor[name] = n
  const rest = ranked.slice(VENDORS_KEPT).reduce((sum, [, n]) => sum + n, 0)
  if (rest) by_vendor.Other = (by_vendor.Other ?? 0) + rest

  const stage2 = stats.stage2 === 'native' || stats.stage2 === 'wasm' ? stats.stage2 : 'off'
  const version = isObject(data.tool) && typeof data.tool.version === 'string' ? data.tool.version.slice(0, 20) : ''
  return {
    tool_version: version,
    files,
    duration_ms: count(stats.durationMs) ?? 0,
    findings: findings.filter(isObject).length,
    commits: count(stats.commits),
    stage2,
    by_severity,
    by_source,
    by_vendor,
    cards,
  }
}

/** The cards of a saved report, checked: what the database returns is read as data, never trusted. */
export function keptCards(r: Pick<Saved, 'cards'>): KeptCard[] {
  if (!Array.isArray(r.cards)) return []
  return r.cards
    .filter(isObject)
    .slice(0, CARDS_KEPT)
    .map((c) => ({
      s: SEVERITIES.includes(c.s as Severity) ? (c.s as Severity) : 'low',
      o: SOURCES.includes(c.o as Source) ? (c.o as Source) : 'rule',
      v: vendorName(c.v),
    }))
}

/** When the scan ran, as far as the browser can tell: the time the report file was written. */
export function scannedAt(lastModified: number, now = Date.now()): string | undefined {
  const fiveYears = 5 * 365 * 24 * 3600 * 1000
  return lastModified > 0 && lastModified <= now + 60_000 && lastModified > now - fiveYears ? new Date(lastModified).toISOString() : undefined
}

/** The newest report of each project among the given ones (oldest first in, newest per label out). */
export function latestPerProject(reports: readonly Saved[]): Saved[] {
  const latest = new Map<string, Saved>()
  for (const r of reports) {
    const seen = latest.get(r.label)
    if (!seen || seen.created_at <= r.created_at) latest.set(r.label, r)
  }
  return [...latest.values()]
}

/** Vendor counts added up over the given reports, largest first. */
export function vendorTotals(reports: readonly Saved[]): Array<[string, number]> {
  const totals = new Map<string, number>()
  for (const r of reports) for (const [name, n] of Object.entries(r.by_vendor ?? {})) totals.set(name, (totals.get(name) ?? 0) + (count(n) ?? 0))
  return [...totals].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

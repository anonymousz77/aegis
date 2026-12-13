/**
 * What a search result shows: the few lines of the chunk that match the query
 * best, with the matching words marked. Plain data; the view renders it as text.
 */
import { codeTokens } from './tokens'

export interface PreviewLine {
  text: string
  /** Half-open character ranges to highlight, in order, not overlapping. */
  marks: [start: number, end: number][]
}

export interface Preview {
  /** 1-based line of `lines[0]`. */
  startLine: number
  lines: PreviewLine[]
}

const LINES = 5
const MAX_CHARS = 200
const MAX_TERMS = 32

/** Words of the query worth highlighting. */
export function queryTerms(query: string): string[] {
  return [...new Set(codeTokens(query))].filter((t) => t.length > 1).slice(0, MAX_TERMS)
}

const isLetter = (c: string | undefined): boolean => c !== undefined && /[A-Za-z]/.test(c)
const isLower = (c: string | undefined): boolean => c !== undefined && /[a-z]/.test(c)

/** Places where `term` starts a word or an identifier part; short terms must be the whole part. */
function matches(line: string, lower: string, term: string): [number, number][] {
  const out: [number, number][] = []
  for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length)) {
    const end = at + term.length
    const startsPart = !isLetter(line[at - 1]) || (isLower(line[at - 1]) && !isLower(line[at]))
    if (startsPart && (term.length > 3 || !isLower(line[end]))) out.push([at, end])
  }
  return out
}

function merged(ranges: [number, number][]): [number, number][] {
  const out: [number, number][] = []
  for (const [s, e] of ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = out[out.length - 1]
    if (last && s <= last[1]) last[1] = Math.max(last[1], e)
    else out.push([s, e])
  }
  return out
}

/** `lines` is the whole file; the chunk covers `startLine`..`endLine` (1-based, inclusive). */
export function previewOf(lines: readonly string[], startLine: number, endLine: number, terms: readonly string[]): Preview {
  const chunk = lines.slice(startLine - 1, endLine).map((l) => l.slice(0, MAX_CHARS * 4).replace(/\r$/, '').replace(/\t/g, '  '))
  while (chunk.length > 0 && chunk[chunk.length - 1].trim() === '') chunk.pop()
  const found = chunk.map((line) => {
    const lower = line.toLowerCase()
    return new Set(terms.filter((t) => matches(line, lower, t).length > 0))
  })
  let best = 0
  let bestScore = 0
  for (let i = 0; i < chunk.length; i++) {
    // A window that starts on a matching line and covers the most different words.
    if (found[i].size === 0) continue
    const covered = new Set(found.slice(i, i + LINES).flatMap((s) => [...s]))
    if (covered.size > bestScore) {
      best = i
      bestScore = covered.size
    }
  }
  const from = Math.max(0, Math.min(best, chunk.length - LINES))
  const shown = chunk.slice(from, from + LINES)
  const indent = Math.min(...shown.filter((l) => l.trim() !== '').map((l) => l.length - l.trimStart().length), MAX_CHARS)
  return {
    startLine: startLine + from,
    lines: shown.map((l) => {
      const text = l.slice(indent, indent + MAX_CHARS).trimEnd()
      const lower = text.toLowerCase()
      return { text, marks: merged(terms.flatMap((t) => matches(text, lower, t))) }
    }),
  }
}

/**
 * Search terms of code and queries (ADR-0006): identifiers are split at case
 * changes, underscores and digits, and kept whole too, so "parse response"
 * finds `parseHTTPResponse` and `parseHTTPResponse` finds exactly itself.
 */

const STOPWORDS = new Set(
  'a an and are as at be by can do does for from how i if in into is it its my of on or our s so that the their then there this to was we what when where which who why will with you your'.split(
    ' '
  )
)

/** Longer "words" are encoded data; only their start is indexed. */
const MAX_WORD = 128

/** Plural folding only: stronger stemming merges unrelated identifiers. */
function singular(w: string): string {
  if (w.length < 4 || !/^[a-z]+$/.test(w)) return w
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`
  if (/(ss|sh|ch|x|z)es$/.test(w)) return w.slice(0, -2)
  if (w.endsWith('s') && !/(ss|us|is)$/.test(w)) return w.slice(0, -1)
  return w
}

export function codeTokens(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/[A-Za-z_$][\w$]*|\d+/g)) {
    const word = m[0].slice(0, MAX_WORD)
    const parts = word
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z])(?=[A-Z][a-z])/g, '$1 ')
      .replace(/([A-Za-z])(\d)/g, '$1 $2')
      .replace(/(\d)([A-Za-z])/g, '$1 $2')
      .split(/[\s_$]+/)
      .filter(Boolean)
    if (parts.length > 1) out.push(word.toLowerCase())
    for (const p of parts) {
      const t = singular(p.toLowerCase())
      if (!STOPWORDS.has(t)) out.push(t)
    }
  }
  return out
}

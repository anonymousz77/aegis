/**
 * Glob matching over root-relative paths with forward slashes: `**`, `*`, `?`
 * and `{a,b}`. A match on a folder covers everything below it. Patterns come
 * from workspace settings, so matching is polynomial by construction instead of
 * being translated into a regular expression that a hostile pattern could stall.
 */
const MAX_ALTERNATIVES = 64
const MAX_GLOB_CHARS = 1000

/** Expands `{a,b}` groups, innermost first; stops at MAX_ALTERNATIVES. */
function expandBraces(glob: string): string[] {
  let patterns = [glob]
  for (;;) {
    let changed = false
    const next: string[] = []
    for (const p of patterns) {
      const close = p.indexOf('}')
      const open = close < 0 ? -1 : p.lastIndexOf('{', close)
      if (open < 0) {
        next.push(p)
        continue
      }
      changed = true
      for (const option of p.slice(open + 1, close).split(',')) next.push(p.slice(0, open) + option + p.slice(close + 1))
    }
    patterns = next
    if (!changed) return patterns
    if (patterns.length > MAX_ALTERNATIVES) return []
  }
}

/** One path segment against one pattern segment (`*`, `?`), with a single backtrack point. */
function segmentMatches(pattern: string, text: string): boolean {
  let p = 0
  let t = 0
  let star = -1
  let resume = 0
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === '?' || (pattern[p] === text[t] && pattern[p] !== '*'))) {
      p++
      t++
    } else if (pattern[p] === '*') {
      star = p++
      resume = t
    } else if (star >= 0) {
      p = star + 1
      t = ++resume
    } else return false
  }
  while (pattern[p] === '*') p++
  return p === pattern.length
}

function pathMatches(pattern: readonly string[], segments: readonly string[]): boolean {
  // reachable[j]: the pattern so far can consume exactly the first j segments.
  let reachable = new Array<boolean>(segments.length + 1).fill(false)
  reachable[0] = true
  pattern.forEach((part, i) => {
    const next = new Array<boolean>(segments.length + 1).fill(false)
    if (part === '**') {
      // A trailing `**` needs at least one segment: `dist/**` is what is inside dist.
      const least = i === pattern.length - 1 ? 1 : 0
      let seen = false
      for (let j = 0; j <= segments.length; j++) {
        if (j - least >= 0 && reachable[j - least]) seen = true
        next[j] = seen
      }
    } else {
      for (let j = 0; j < segments.length; j++) next[j + 1] = reachable[j] && segmentMatches(part, segments[j])
    }
    reachable = next
  })
  // Matching a folder is enough to cover the files in it.
  return reachable.some((r, j) => r && j > 0)
}

export function globMatcher(glob: string): (rel: string) => boolean {
  if (glob.length > MAX_GLOB_CHARS) return () => false
  const patterns = expandBraces(glob.trim())
    .map((p) =>
      p
        .split('/')
        .filter((s) => s !== '' && s !== '.')
        .filter((s, i, all) => !(s === '**' && all[i - 1] === '**'))
    )
    .filter((p) => p.length > 0)
  return (rel) => {
    const segments = rel.split('/')
    return patterns.some((p) => pathMatches(p, segments))
  }
}

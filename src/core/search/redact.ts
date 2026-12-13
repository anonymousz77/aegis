/**
 * Credentials never enter the search index: every span the rules or the
 * entropy check report is overwritten with spaces first. Offsets and line
 * breaks stay, so chunk positions still match the file.
 */
import { scan } from '../secrets/pipeline'

export function blankSecrets(text: string, filePath: string): string {
  const spans = scan(text, { filePath })
    .map((f) => [f.startOffset, f.endOffset] as const)
    .sort((a, b) => a[0] - b[0])
  let out = ''
  let at = 0
  for (const [start, end] of spans) {
    if (end <= at) continue
    const from = Math.max(start, at)
    out += text.slice(at, from) + text.slice(from, end).replace(/[^\r\n]/g, ' ')
    at = end
  }
  return out + text.slice(at)
}

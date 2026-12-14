/**
 * Credentials stay out of the search index: every span the rules or the
 * entropy check report is overwritten with spaces first, and so is every value
 * assigned to a name such as `password` or `api_key`, however short. Offsets and
 * line breaks stay, so chunk positions still match the file.
 */
import { CREDENTIAL_IDENTIFIER, extractCandidates, type Candidate } from '../secrets/candidates'
import { identifierHint } from '../secrets/contextFeatures'
import { scan } from '../secrets/pipeline'

/** An unquoted value without digits is more likely code (`token = request.headers.authorization`). */
function namedCredential(text: string, c: Candidate): boolean {
  if (c.quote === 0 && !/\d/.test(c.token)) return false
  if (c.origin === 'keyword') return true
  const name = identifierHint(text, c.start)
  return name !== null && CREDENTIAL_IDENTIFIER.test(name)
}

export function blankSecrets(text: string, filePath: string): string {
  const spans = [
    ...scan(text, { filePath }).map((f) => [f.startOffset, f.endOffset] as const),
    ...extractCandidates(text)
      .filter((c) => namedCredential(text, c))
      .map((c) => [c.start, c.end] as const),
  ].sort((a, b) => a[0] - b[0])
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

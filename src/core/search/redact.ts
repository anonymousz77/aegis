/**
 * Credentials stay out of the search index: every span the rules or the
 * entropy check report is overwritten with spaces first, and so is every value
 * assigned to a name such as `password` or `api_key`, however short. Offsets and
 * line breaks stay, so chunk positions still match the file.
 */
import { CREDENTIAL_IDENTIFIER, extractCandidates, type Candidate } from '../secrets/candidates'
import { identifierHint } from '../secrets/contextFeatures'
import { scan } from '../secrets/pipeline'

type Span = readonly [start: number, end: number]

/** An unquoted value without digits is more likely code (`token = request.headers.authorization`). */
function namedCredential(text: string, c: Candidate): boolean {
  if (c.quote === 0 && !/\d/.test(c.token)) return false
  if (c.origin === 'keyword') return true
  const name = identifierHint(text, c.start)
  return name !== null && CREDENTIAL_IDENTIFIER.test(name)
}

/** `name =`, `"name":`, `name: Type =`, `name :=`, `name =>`, up to where the value starts. */
const ASSIGNMENT = /(?<![\w.-])([A-Za-z_][\w.-]{0,200})["'`\])]{0,3}[ \t]{0,20}(?::[ \t]{0,20}[A-Za-z_][\w.<>[\]]{0,40}[ \t]{0,20}(?==))?(?::=|=>|[:=])[ \t]{0,20}/g

/** In these files a value without quotes is a value and no code. */
const SETTINGS_FILE = /\.(?:ya?ml|ini|properties|toml|conf|cfg|cnf|config|txt|md|rst)$/i

/** The detector starts at eight characters and stops at spaces; the index must not hold `"abc123"` or a passphrase either. */
function assignedValues(text: string, filePath: string): Span[] {
  const out: Span[] = []
  const settings = SETTINGS_FILE.test(filePath)
  for (const m of text.matchAll(ASSIGNMENT)) {
    if (!CREDENTIAL_IDENTIFIER.test(m[1])) continue
    const start = m.index + m[0].length
    const lineEnd = text.indexOf('\n', start)
    const line = text.slice(start, Math.min(lineEnd === -1 ? text.length : lineEnd, start + 2000))
    const quoted = /^(["'`])((?:\\.|(?!\1)[^\\])*)/.exec(line)
    if (quoted) out.push([start + 1, start + 1 + quoted[2].length])
    else if (settings) out.push([start, start + line.length])
  }
  return out
}

export function blankSecrets(text: string, filePath: string): string {
  const spans: Span[] = [
    ...scan(text, { filePath }).map((f): Span => [f.startOffset, f.endOffset]),
    ...extractCandidates(text)
      .filter((c) => namedCredential(text, c))
      .map((c): Span => [c.start, c.end]),
    ...assignedValues(text, filePath),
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

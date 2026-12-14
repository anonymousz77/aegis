/**
 * Credentials stay out of the search index: every span the rules or the
 * entropy check report is overwritten with spaces first, and so is every literal
 * assigned to a name such as `password` or `api_key`, however short. In prose that
 * is the first word after the name, since the rest is mostly a sentence. Offsets
 * and line breaks stay, so chunk positions still match the file.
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

/** Names that say "credential" wherever they stand, so that `dbpassword` counts too. */
const CREDENTIAL_WORD =
  /password|passwd|passphrase|pwd|secret|credential|bearer|webhook|api[-_]?key|access[-_]?key|private[-_]?key|session[-_]?key|signing[-_]?key|conn(?:ection)?[-_]?str/i
/** Names that count only at the end of a word: not in `author`, `tokenizer` or `passenger`. */
const CREDENTIAL_ENDING = /(?:[Pp]ass|[Tt]okens?|[Aa]uth)\d*(?![a-z])|(?:PASS|TOKENS?|AUTH)\d*(?![A-Z])/
const namesCredential = (name: string): boolean => CREDENTIAL_WORD.test(name) || CREDENTIAL_ENDING.test(name)

/** `name =`, `"name":`, `name: Type =`, `name :=`, `name =>`, `--name=`, up to where the value starts. */
const ASSIGNMENT = /(?<![\w.-])-{0,2}([A-Za-z_][\w.-]{0,200})["'`\])]{0,3}[ \t]{0,20}(?::[ \t]{0,20}-{0,2}([A-Za-z_][\w.<>[\]-]{0,40})[ \t]{0,20}(?==))?(?::=|=>|[:=])[ \t]{0,20}/g
/** `ENV NAME value`, the older form without an equals sign. */
const DOCKER_ENV = /^[ \t]*ENV[ \t]+([A-Za-z_]\w{0,200})[ \t]+(?=[^\s=])/gim
/** A literal, perhaps with a prefix (`b"`, `rb'`, `@"`) or in triple quotes. */
const LITERAL = /^((?:[A-Za-z]{1,3}|[$@]{1,2}|r#{1,3})?("""|'''|["'`]))((?:\\.|(?!\2)[^\\])*)/

/** What a value without quotes is: the whole rest of the line, one word, or code. */
const SETTINGS_FILE = /\.(?:ya?ml|ini|properties|toml|conf|cfg|cnf|config|env[\w.-]*|bat|cmd)$/i
const WORD_FILE = /(?:\.(?:sh|bash|zsh|ksh|fish|txt|md|mdx|rst|adoc|dockerfile)|(?:^|[\\/])(?:Dockerfile|Containerfile)[\w.-]*|(?:^|[\\/])\.\w*(?:profile|rc))$/i

/** The detector starts at eight characters and stops at spaces; the index must not hold `"abc123"` or a passphrase either. */
function assignedValues(text: string, filePath: string): Span[] {
  const out: Span[] = []
  const unquoted = SETTINGS_FILE.test(filePath) ? /^.+/ : WORD_FILE.test(filePath) ? /^(?!\$[({A-Za-z_])[^\s;|&]+/ : null
  const add = (name: string, start: number): void => {
    const lineEnd = text.indexOf('\n', start)
    const line = text.slice(start, Math.min(lineEnd === -1 ? text.length : lineEnd, start + 2000))
    const quoted = LITERAL.exec(line)
    if (quoted) return void out.push([start + quoted[1].length, start + quoted[0].length])
    const value = unquoted?.exec(line)?.[0]
    // `max_tokens: 4096` is a limit.
    if (value && !(/tokens$/i.test(name) && /^\d+\W*$/.test(value))) out.push([start, start + value.length])
  }
  for (const m of text.matchAll(ASSIGNMENT)) {
    const name = [m[1], m[2]].find((n) => n !== undefined && namesCredential(n))
    if (name) add(name, m.index + m[0].length)
  }
  if (WORD_FILE.test(filePath)) for (const m of text.matchAll(DOCKER_ENV)) if (namesCredential(m[1])) add(m[1], m.index + m[0].length)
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

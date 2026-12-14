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

/** `name =`, `"name":`, `name :=`, `name =>`, `--name=`, `name[] =`, `name?:`, up to where the value starts. */
const ASSIGNMENT = /(?<![\w.-])-{0,2}([A-Za-z_][\w.-]{0,200})(?:\[\w{0,20}\])?["'`\])?!]{0,3}[ \t]{0,20}(?::=|=>|[:=])[ \t]{0,20}/g
/** The same with a type in between: `name: string | null =`, `name: &'static str =`, Go's `name string =`. */
const TYPED_ASSIGNMENT =
  /(?<![\w.-])([A-Za-z_][\w.-]{0,200})[?!]?(?:[ \t]{0,20}:[ \t]{0,20}(?:&'\w{1,20} )?[^\n=:;,"'`{}()]{1,80}|[ \t]{1,20}[*[\]\w.]{1,60}[ \t]{0,20})=(?![=>])[ \t]{0,20}/g
/** `ENV NAME value`, the older form without an equals sign. */
const DOCKER_ENV = /^[ \t]*ENV[ \t]+([A-Za-z_]\w{0,200})[ \t]+(?=[^\s=])/gim
/** `--password value` on a command line. */
const FLAG = /(?<![\w-])--?([A-Za-z][\w-]{0,100})[ \t]{1,20}(?=[^\s\-|&;<>])/g
/** `define('NAME', "value")`, `Setenv("NAME", "value")`, `#define NAME "value"`, `setPassword("value")`. */
const CALLS = [
  /\([ \t]{0,20}["']([\w.-]{1,200})["'][ \t]{0,20},[ \t]{0,20}(?=["'`])/g,
  /#[ \t]{0,20}define[ \t]{1,20}(\w{1,200})[ \t]{1,20}(?=["'])/g,
  /\b(?:set|with)_?(\w{1,200})\([ \t]{0,20}(?=["'`])/gi,
]
/** `<password>value</password>`, `<key>Password</key><string>value</string>`, `key="Password" value="value"`. */
const MARKUP = [
  /<([A-Za-z][\w.:-]{0,100})(?:[ \t][^<>\n]{0,300})?>(?=[^<])/g,
  /<key>([^<>\n]{1,200})<\/key>\s{0,200}<string>(?=[^<])/g,
  /\b(?:key|name)[ \t]{0,5}=[ \t]{0,5}["']([^"'\n]{1,200})["'][ \t]{1,20}value[ \t]{0,5}=[ \t]{0,5}(?=["'])/gi,
]

/** From the separator to a literal that does not follow at once: a bracket, a line break, or both; also Go's `[]byte(`. */
const GAP = /^(?:\[\]\w{1,10})?[([]?[ \t]{0,20}(?:\\?\r?\n[ \t]{0,200})?[([]?[ \t]{0,20}/
/** A literal on one line, perhaps with a prefix (`b"`, `rb'`, `@"`), closed or not. */
const LITERAL = /^((?:[A-Za-z]{1,3}|[$@]{1,2}|r#{1,3})?(["'`]))((?:\\.|(?!\2)[^\\\n])*)(\2)?/
/** A literal that may go over several lines. Not one in backticks: the one found may be the end of another literal. */
const LONG_LITERAL = /^((?:[A-Za-z]{1,3}|[$@]{1,2})?("""|'''))((?:\\[^]|(?!\2)[^\\])*)\2/
const LONG_START = /^(?:[A-Za-z]{1,3}|[$@]{1,2})?(?:"""|''')/
const MAX_LITERAL = 8000

/** What a value without quotes is: the whole rest of the line, one word, or code. */
const PROGRAM = /\.(?:[cm]?[jt]sx?|py|go|java|kt|rs|cs|c|h|cc|cpp|hpp|rb|php|swift|scala)$/i
const SETTINGS_FILE = /\.(?:ya?ml|ini|properties|toml|conf|cfg|cnf|config|env(?:[._-][\w.-]*)?|bat|cmd)$/i
const YAML_FILE = /\.ya?ml$/i
const WORD_FILE = /(?:\.(?:sh|bash|zsh|ksh|fish|txt|md|mdx|rst|adoc|dockerfile)|(?:^|[\\/])(?:Dockerfile|Containerfile)[\w.-]*|(?:^|[\\/])\.\w*(?:profile|rc))$/i
const MARKUP_FILE = /\.(?:xml|config|plist|csproj|props|targets|xaml|html?|md|mdx|txt)$/i
const SHELL_WORD = /^(?!\$[({A-Za-z_])[^\s;|&]+/
/** Below a name in YAML: another name or a list, not a value. */
const YAML_NESTED = /^[ \t]*(?:-(?:[ \t\r]|$)|[^#"'\s][^"':]*:(?:[ \t\r]|$)|["'][^"']*["'][ \t]*:)/

const indent = (line: string): number => line.length - line.trimStart().length

/** The detector starts at eight characters and stops at spaces; the index must not hold `"abc123"` or a passphrase either. */
function assignedValues(text: string, filePath: string): Span[] {
  const out: Span[] = []
  const settings = SETTINGS_FILE.test(filePath) && !PROGRAM.test(filePath)
  const words = !settings && WORD_FILE.test(filePath)
  const yaml = YAML_FILE.test(filePath)
  const python = /\.pyi?$/i.test(filePath)
  const lineAt = (start: number): string => {
    const part = text.slice(start, start + 2000)
    const end = part.indexOf('\n')
    return end === -1 ? part : part.slice(0, end)
  }

  /** The literal at `start`. Where values need no quotes, letters before one belong to the value. */
  const literal = (start: number): Span | null => {
    const long = LONG_START.test(text.slice(start, start + 6)) ? LONG_LITERAL.exec(text.slice(start, start + MAX_LITERAL)) : null
    const m = long ?? LITERAL.exec(lineAt(start))
    if (!m) return null
    const inside: Span = [start + m[1].length, start + m[1].length + m[3].length]
    if (m[1] === m[2] || !(settings || words)) return inside
    return words && (long || m[4]) ? [start, start + m[0].length] : null
  }

  /** The lines of a YAML block (`name: |`), or a value that starts on the line after its name. */
  const yamlLines = (start: number): Span | null => {
    const first = /^(?:[|>][-+\d]{0,2})?[ \t]*(?:#.*)?$/.exec(lineAt(start).trimEnd())
    if (!first) return null
    const block = /^[|>]/.test(first[0])
    const depth = indent(text.slice(text.lastIndexOf('\n', start - 1) + 1, start))
    const from = text.indexOf('\n', start) + 1
    let end = from
    while (from > 0 && end < text.length && end - from < MAX_LITERAL) {
      const next = text.indexOf('\n', end)
      const line = text.slice(end, next === -1 ? text.length : next)
      if (line.trim() !== '' && (indent(line) <= depth || (!block && YAML_NESTED.test(line)))) break
      end = next === -1 ? text.length : next + 1
    }
    return end > from ? [from, end] : null
  }

  const add = (name: string, start: number, word = false): void => {
    const between = GAP.exec(text.slice(start, start + 300))![0]
    // In Python, a text on the line after a colon describes the function.
    const gap = between.includes('\n') && python && /:[ \t]*$/.test(text.slice(Math.max(0, start - 22), start)) ? 0 : between.length
    const span = literal(start) ?? (yaml ? yamlLines(start) : null) ?? (gap > 0 ? literal(start + gap) : null)
    if (span) return void out.push(span)
    const value = (word || words ? SHELL_WORD : settings ? /^.+/ : null)?.exec(lineAt(start))?.[0]
    // `max_tokens: 4096` is a limit.
    if (value && !(/tokens$/i.test(name) && /^\d+\W*$/.test(value))) out.push([start, start + value.length])
  }
  const each = (pattern: RegExp, found: (name: string, start: number) => void): void => {
    let blanked = 0 // a name inside a value that goes anyway needs no look
    for (const m of text.matchAll(pattern)) {
      const start = m.index + m[0].length
      if (start < blanked || !namesCredential(m[1])) continue
      const before = out.length
      found(m[1], start)
      if (out.length > before) blanked = out[before][1]
    }
  }

  each(ASSIGNMENT, (name, start) => add(name, start))
  each(TYPED_ASSIGNMENT, (name, start) => add(name, start))
  for (const call of CALLS) each(call, (name, start) => add(name, start))
  if (words) each(DOCKER_ENV, (name, start) => add(name, start))
  if (words || settings) each(FLAG, (name, start) => add(name, start, true))
  if (MARKUP_FILE.test(filePath)) {
    for (const element of MARKUP) {
      each(element, (_, start) => {
        // Only up to a closing tag: `<password>` in a manual is a placeholder, and what follows is the manual.
        const inside = /^([^<]*)<\//.exec(text.slice(start, start + 2000))
        const span = literal(start) ?? (inside ? ([start, start + inside[1].length] as const) : null)
        if (span) out.push(span)
      })
    }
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

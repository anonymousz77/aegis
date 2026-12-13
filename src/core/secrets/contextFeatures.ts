import { KNOWN_EXAMPLE_VALUES } from './rules'

/** Substrings in an identifier name or file path that suggest "not a live secret". */
export const DOWNGRADE_KEYWORDS = ['example', 'fake', 'mock', 'dummy', 'sample', 'placeholder', 'demo', 'test']

const TEST_PATH_SEGMENT_RE = /(^|[\\/])(__tests__|__mocks__|fixtures?)([\\/]|$)/i
const TEST_FILENAME_RE = /(\.(test|spec)\.|(^|[\\/])test_|_test\.)/i

export function isTestFilePath(filePath: string): boolean {
  return TEST_PATH_SEGMENT_RE.test(filePath) || TEST_FILENAME_RE.test(filePath)
}

export function containsDowngradeKeyword(value: string): boolean {
  const lower = value.toLowerCase()
  return DOWNGRADE_KEYWORDS.some((kw) => lower.includes(kw))
}

/** Best-effort, per-line comment marker check — no block-comment/tree-sitter support until M5. */
const LINE_COMMENT_MARKERS = ['//', '#', '--', ';', '%']

export function isCommentLine(line: string): boolean {
  const trimmed = line.trimStart()
  return LINE_COMMENT_MARKERS.some((marker) => trimmed.startsWith(marker))
}

/** How far back a name is looked for; every pattern below is anchored to the value. */
export const LOOK_BEHIND = 160
/** An opening quote, with the string prefixes of Python, C# and C++. */
const OPEN = `(?:(?:[brfuBRFUL]{1,2}|[$@])?['"\`])`
const NAME = '[A-Za-z_$][\\w$]*'
/** A type between a name and `=`: `str`, `&'static str`, `string | null`, `Vec<u8>`. */
const TYPE = `(?:&(?:'\\w+[ \\t]+)?(?:mut[ \\t]+)?)?[A-Za-z_][\\w.<>\\[\\]?]*(?:[ \\t]*\\|[ \\t]*[\\w<>\\[\\]]+)*`

/**
 * The ways a name stands before its value, most specific first: the general
 * last pattern would answer `value` for `<add key="DbPassword" value="…"/>` and
 * `str` for `password: str = "…"`.
 */
const NAME_BEFORE_VALUE: readonly RegExp[] = [
  // <add key="name" value="…"/>
  /\b(?:key|name|id)\s*=\s*["']([^"'<>\s]+)["']\s+value\s*=\s*["']$/i,
  // - name: NAME \n value: …
  /\bname\s*:\s*['"]?([\w.-]+)['"]?[ \t]*\r?\n\s*value\s*:\s*['"]?$/i,
  // <entry key="name">…
  /<[\w.-]+\s+(?:key|name|id)\s*=\s*["']([^"'<>]+)["'][^<>]*>$/i,
  // <name>…
  /<([A-Za-z_][\w.-]*)(?:\s[^<>]*)?>$/,
  // --name …, --name=…
  /(?:^|[\s"'`[(])--([A-Za-z][\w-]*)(?:=|[ \t]+)['"]?$/,
  // #define NAME "…"
  /#[ \t]*define[ \t]+([A-Za-z_]\w*)[ \t]+["']?$/,
  // config["name"] = "…", ENV['NAME'] || '…', getenv("NAME") or "…"
  new RegExp(`['"]([\\w.-]+)['"]\\s*[\\])]\\s*(?:=>?|:|\\|\\||\\?\\?|\\?:|or\\b)\\s*${OPEN}$`),
  // setProperty("name", "…")
  new RegExp(`\\(\\s*['"]([A-Za-z_][\\w.-]*)['"]\\s*,\\s*${OPEN}$`),
  // env.NAME || '…'
  new RegExp(`(${NAME})\\s*(?:\\|\\||\\?\\?|\\?:|\\bor\\b)\\s*${OPEN}$`),
  // char name[] = "…"
  new RegExp(`(${NAME})\\s*\\[\\s*\\d*\\s*\\]\\s*=\\s*${OPEN}$`),
  // name: Type = "…"
  new RegExp(`(${NAME})[ \\t]*\\??:[ \\t]*${TYPE}[ \\t]*=[ \\t]*${OPEN}$`),
  // name = …, name: …, name := …, 'name' => …
  new RegExp(`['"]?(${NAME})['"]?\\s*(?::=|=>|[:=])\\s*${OPEN}?$`),
]

/**
 * The name a value is given: the variable, key, parameter, element or flag
 * directly before `matchStart`, or null. A set of patterns, not a parser: it
 * covers the usual ways to write a constant in the languages Aegis scans.
 */
export function identifierHint(text: string, matchStart: number): string | null {
  const before = text.slice(Math.max(0, matchStart - LOOK_BEHIND), matchStart)
  // All patterns end in an operator, quote, bracket or blank: most values fail here.
  if (!/[=:>"'`\s]$/.test(before)) return null
  for (const pattern of NAME_BEFORE_VALUE) {
    const match = pattern.exec(before)
    if (match) return match[1]
  }
  return null
}

export function isKnownExampleValue(token: string, ruleId: string | null): boolean {
  if (KNOWN_EXAMPLE_VALUES.has(token)) return true
  if (ruleId === 'aws-access-token' && token.includes('EXAMPLE')) return true
  return false
}

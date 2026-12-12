/**
 * Pure text logic behind the secret quick-fixes (DESIGN "Developer workflow"):
 * naming the environment variable, the per-language access expression, the
 * `.env` / `.gitignore` edits and the `aegis-allow-next-line` comment. Kept free
 * of the VS Code API so every edit is unit-tested.
 */
import { ALLOW_NEXT_LINE_MARKER } from '../core/suppress'

const GENERIC_NAME = 'AEGIS_SECRET'

/** `stripeAPIKey` → `STRIPE_API_KEY`, `config.github.token` → `TOKEN`, `api-key` → `API_KEY`. */
export function toEnvName(identifier: string): string {
  const last = identifier.split('.').filter(Boolean).pop() ?? identifier
  const words = last
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
  const name = words.join('_').toUpperCase()
  if (!name) return GENERIC_NAME
  return /^[0-9]/.test(name) ? `_${name}` : name
}

/** Assignment operator, an optional wrapping call, a string prefix and the opening quote, at the end. */
const OPERATOR_TAIL = /(?::=|=>|=|:)\s*(?:[A-Za-z_][\w.]*\()?\s*[rbuf]?['"`]?$/
const TYPE_WORDS = new Set(['string', 'String', 'str', 'int', 'bool', 'char', 'byte', 'var', 'let', 'const', 'val', 'final', 'auto'])

/** The identifier a value at the end of `prefix` is assigned to, or null. */
function assignedIdentifier(prefix: string): string | null {
  const op = OPERATOR_TAIL.exec(prefix)
  if (!op) return null
  const lhs = prefix
    .slice(0, op.index)
    .replace(/:\s*[\w.<>[\]|&]+\s*$/, '') // TypeScript / Python / Rust annotation
    .replace(/['"\]\s]+$/, '') // closing quote and bracket of settings['key']
  const words = lhs.match(/[A-Za-z_$][\w$.-]*/g) ?? []
  let word = words.pop()
  while (word !== undefined && TYPE_WORDS.has(word)) word = words.pop()
  return word ?? null
}

/** Name for the variable that will hold the secret on `line` starting at `tokenStart`. */
export function envVarName(line: string, tokenStart: number, existing: ReadonlySet<string>): string {
  const id = assignedIdentifier(line.slice(0, tokenStart))
  const base = id ? toEnvName(id) : GENERIC_NAME
  if (!existing.has(base)) return base
  for (let i = 2; ; i++) if (!existing.has(`${base}_${i}`)) return `${base}_${i}`
}

const JS_LIKE = ['javascript', 'typescript', 'javascriptreact', 'typescriptreact', 'vue', 'svelte']

/** Expression that reads `name` from the environment in `languageId`, or null when not applicable. */
export function envAccess(languageId: string, name: string): string | null {
  if (JS_LIKE.includes(languageId)) return `process.env.${name}`
  switch (languageId) {
    case 'python':
      return `os.environ["${name}"]`
    case 'go':
      return `os.Getenv("${name}")`
    case 'java':
    case 'kotlin':
    case 'scala':
      return `System.getenv("${name}")`
    case 'ruby':
      return `ENV["${name}"]`
    case 'rust':
      return `std::env::var("${name}").expect("${name} must be set")`
    case 'csharp':
      return `Environment.GetEnvironmentVariable("${name}")`
    case 'php':
      return `getenv('${name}')`
    case 'shellscript':
      return `"\${${name}}"`
    default:
      return null
  }
}

/**
 * When the token is the entire content of a quoted literal, the span of the
 * literal including its quotes (so the replacement drops them); otherwise null
 * (the secret is embedded in a larger string and is replaced in place).
 */
export function literalSpan(line: string, start: number, end: number): { start: number; end: number } | null {
  const open = line[start - 1]
  const close = line[end]
  if (open !== undefined && open === close && (open === '"' || open === "'" || open === '`')) {
    return { start: start - 1, end: end + 1 }
  }
  return null
}

const SLASH = new Set([
  ...JS_LIKE,
  'java',
  'kotlin',
  'scala',
  'c',
  'cpp',
  'csharp',
  'go',
  'rust',
  'php',
  'swift',
  'dart',
  'groovy',
  'jsonc',
  'objective-c',
  'objective-cpp',
  'fsharp',
])
const HASH = new Set([
  'python',
  'ruby',
  'shellscript',
  'yaml',
  'dockerfile',
  'makefile',
  'perl',
  'r',
  'toml',
  'properties',
  'dotenv',
  'ini',
  'powershell',
  'terraform',
  'hcl',
  'elixir',
  'coffeescript',
  'julia',
  'nix',
])
const DASH = new Set(['sql', 'lua', 'haskell', 'ada'])
const ANGLE = new Set(['html', 'xml', 'markdown', 'xsl'])

/** `<indent><comment> aegis-allow-next-line`, or null for formats without comments (JSON). */
export function allowNextLineComment(languageId: string, indent: string): string | null {
  if (SLASH.has(languageId)) return `${indent}// ${ALLOW_NEXT_LINE_MARKER}`
  if (HASH.has(languageId)) return `${indent}# ${ALLOW_NEXT_LINE_MARKER}`
  if (DASH.has(languageId)) return `${indent}-- ${ALLOW_NEXT_LINE_MARKER}`
  if (ANGLE.has(languageId)) return `${indent}<!-- ${ALLOW_NEXT_LINE_MARKER} -->`
  if (languageId === 'latex' || languageId === 'erlang') return `${indent}% ${ALLOW_NEXT_LINE_MARKER}`
  if (languageId === 'clojure' || languageId === 'lisp' || languageId === 'scheme') return `${indent}; ${ALLOW_NEXT_LINE_MARKER}`
  return null
}

const DOTENV_SAFE = /^[A-Za-z0-9_./:@%+=,-]+$/

/**
 * `.env` value encoding. Safe characters stay bare; anything else is
 * single-quoted (neither shells nor dotenv parsers expand inside single
 * quotes); values with a single quote or a newline are double-quoted with
 * `\`, `"`, `$`, backtick and newline escaped so nothing is ever expanded.
 */
export function dotenvValue(value: string): string {
  if (DOTENV_SAFE.test(value)) return value
  if (!/['\r\n]/.test(value)) return `'${value}'`
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
  return `"${escaped}"`
}

/** Appends `NAME=value` to a .env file's text. */
export function appendDotenv(existing: string | null, name: string, value: string): string {
  const head = existing === null || existing === '' ? '' : existing.endsWith('\n') ? existing : `${existing}\n`
  return `${head}${name}=${dotenvValue(value)}\n`
}

export function dotenvKeys(text: string): Set<string> {
  const keys = new Set<string>()
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(raw)
    if (m) keys.add(m[1])
  }
  return keys
}

/** Patterns that certainly match the root `.env`: `.env`, `/.env`, `**\/.env`, each optionally with `*`. */
const ENV_PATTERN = /^(\/|\*\*\/)?\.env\*?$/

/**
 * True when the root .gitignore certainly ignores `.env`. Used only outside a
 * git repository (inside one, git itself is asked). Fails closed: any `!`
 * negation resets the answer, and patterns this check does not understand
 * count as "not ignored", so the fix appends `.env` (harmless).
 */
export function gitignoreCoversEnv(text: string): boolean {
  let ignored = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd() // leading spaces are part of a gitignore pattern
    if (line.startsWith('!')) ignored = false
    else if (ENV_PATTERN.test(line)) ignored = true
  }
  return ignored
}

export function appendGitignore(existing: string | null): string {
  const head = existing === null || existing === '' ? '' : existing.endsWith('\n') ? existing : `${existing}\n`
  return `${head}.env\n`
}

/**
 * Line at which `import os` must be inserted for `os.environ`, after a shebang,
 * encoding line or `from __future__` imports; null when `os` is already imported.
 */
export function pythonImportOsLine(text: string): number | null {
  if (/^\s*import\s+(?:[\w.]+\s*,\s*)*os\b(?!\.)/m.test(text)) return null
  const lines = text.split(/\r?\n/)
  let at = 0
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if ((i === 0 && l.startsWith('#!')) || /^#.*coding[:=]/.test(l) || /^from\s+__future__\s+import\b/.test(l)) at = i + 1
  }
  return at
}

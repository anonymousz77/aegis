import { identifierHint, LOOK_BEHIND } from './contextFeatures'

/**
 * Broad, recall-oriented candidate extraction for stage-2 (ADR-0001).
 *
 * Stage-2 is the precision filter, so this step is generous: it proposes every
 * token that could plausibly be a credential and lets the classifier decide.
 * Three sources:
 *   - `string`:     contents of a quoted literal (or whitespace-separated pieces
 *                   of it, e.g. "Bearer <token>") with a secret-like charset
 *   - `assignment`: bare right-hand side of `key = value` / `key: value`
 *   - `keyword`:    a value of any printable charset (length ≥ 8) assigned to
 *                   an identifier that names a credential (password, token, …),
 *                   the password of a `scheme://user:password@host` URL, the
 *                   text of such an XML element or the value of such a flag
 *
 * A quoted literal that mixes letters, digits and symbols like a generated key
 * (Django's SECRET_KEY) is proposed whole, even without a telling identifier.
 */

export type CandidateOrigin = 'string' | 'assignment' | 'keyword'

/** 0 = unquoted, 1 = double, 2 = single, 3 = backtick. */
export type QuoteKind = 0 | 1 | 2 | 3

export interface Candidate {
  token: string
  start: number
  end: number
  quote: QuoteKind
  origin: CandidateOrigin
}

export const MIN_CANDIDATE_LENGTH = 16
export const MIN_KEYWORD_CANDIDATE_LENGTH = 8
export const MAX_CANDIDATE_LENGTH = 512
export const MAX_CANDIDATES_PER_FILE = 2000

/** Secret-like charset: base64, base64url, hex, and common token separators. */
const TOKEN_SHAPE = /^[A-Za-z0-9+/=_.~-]+$/
/** Any printable, non-space ASCII (used only behind a credential identifier). */
const PRINTABLE = /^[\x21-\x7e]+$/

export const CREDENTIAL_IDENTIFIER =
  /(pass(word|wd|phrase)?|pwd|secret|token|api[-_]?key|apikey|access[-_]?key|auth|credential|private[-_]?key|client[-_]?secret|bearer|session[-_]?key|signing[-_]?key|webhook|conn(ection)?[-_]?str)/i

const QUOTE_OF: Record<string, QuoteKind> = { '"': 1, "'": 2, '`': 3 }

/** Length range and code-like patterns for symbol-rich literals proposed without any context. */
const MIN_SYMBOL_LITERAL = 20
const MAX_SYMBOL_LITERAL = 128
const CODE_LIKE = /:\/\/|\$\{|\{\{|<\/|=>|&&|\|\||\(\)|\\[nrtxu0"'\\]|%[sdvq]|&[a-z]+[=;]|\.\*/
const SYMBOL = /[^A-Za-z0-9]/g

/** True for a printable literal that looks generated: several symbols, digits and letters, high diversity. */
function looksGenerated(s: string): boolean {
  if (s.length < MIN_SYMBOL_LITERAL || s.length > MAX_SYMBOL_LITERAL || !PRINTABLE.test(s) || CODE_LIKE.test(s)) return false
  const symbols = s.match(SYMBOL) ?? []
  return (
    new Set(symbols).size >= 4 && /[0-9]/.test(s) && /[A-Za-z]/.test(s) && new Set(s).size >= s.length * 0.45 && !/[A-Za-z]{7}/.test(s)
  )
}

/** `scheme://user:password@`; group 1 is everything before the password, group 2 the password. */
const URL_PASSWORD = /([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/'"`]{0,64}:)([^\s@/'"`]{6,128})@/gi

/** Text of an XML element, `<password>…</password>`; groups as above. */
const ELEMENT_TEXT = /(<[A-Za-z_][\w.-]*(?:\s[^<>]{0,120})?>)([^<>\s]{8,512})(?=<\/)/g
/** Value of a command-line flag, `--password …`; groups as above. `--password=…` is an assignment. */
const FLAG_VALUE = /(--(?<=(?:^|\s)--)[A-Za-z][\w-]{0,40}[ \t]+)([^\s'"`-][^\s'"`]{7,511})/g

/** `${DB_PASSWORD}`, `$DB_PASSWORD`, `%s`, `%(password)s`, `<password>`, `{password}`: a reference, not a value. */
const REFERENCE = /^(?:\$[{(].*|\$[A-Z_][A-Z0-9_]*|\$[a-z_]+|%[sdvq]|%\(.*\)s|%[A-Z_]+%|<.*>|\{.*\})$/

export function extractCandidates(text: string): Candidate[] {
  const out: Candidate[] = []
  const seen = new Set<string>()

  const add = (token: string, start: number, quote: QuoteKind, origin: CandidateOrigin): void => {
    if (out.length >= MAX_CANDIDATES_PER_FILE) return
    if (token.length > MAX_CANDIDATE_LENGTH) return
    const key = `${start}:${token.length}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ token, start, end: start + token.length, quote, origin })
  }

  const credentialContext = (start: number): boolean => {
    // The name lies in this window; most values have no such word anywhere near them.
    if (!CREDENTIAL_IDENTIFIER.test(text.slice(Math.max(0, start - LOOK_BEHIND), start))) return false
    const ident = identifierHint(text, start)
    return ident !== null && CREDENTIAL_IDENTIFIER.test(ident)
  }

  const stringRe = /"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`\r\n]*)`/g
  let m: RegExpExecArray | null
  while ((m = stringRe.exec(text)) && out.length < MAX_CANDIDATES_PER_FILE) {
    const content = m[1] ?? m[2] ?? m[3] ?? ''
    const quote = QUOTE_OF[m[0][0]]
    const start = m.index + 1
    if (content.length >= MIN_CANDIDATE_LENGTH && TOKEN_SHAPE.test(content)) {
      add(content, start, quote, 'string')
      continue
    }
    if (content.length >= MIN_KEYWORD_CANDIDATE_LENGTH && PRINTABLE.test(content) && credentialContext(start)) {
      add(content, start, quote, 'keyword')
      continue
    }
    if (looksGenerated(content)) add(content, start, quote, 'string')
    // Otherwise propose each maximal secret-shaped run inside the literal:
    // "Bearer <token>", "postgres://user:<password>@host", "data:...;base64,<payload>".
    const runRe = /[A-Za-z0-9+/=_.~-]+/g
    let p: RegExpExecArray | null
    while ((p = runRe.exec(content))) {
      if (p[0].length >= MIN_CANDIDATE_LENGTH) add(p[0], start + p.index, quote, 'string')
    }
  }

  const assignRe = /[:=][ \t]*([^\s'"`,;)}\]]+)/g
  while ((m = assignRe.exec(text)) && out.length < MAX_CANDIDATES_PER_FILE) {
    const token = m[1]
    const start = m.index + m[0].length - token.length
    if (token.length >= MIN_CANDIDATE_LENGTH && TOKEN_SHAPE.test(token)) {
      add(token, start, 0, 'assignment')
    } else if (token.length >= MIN_KEYWORD_CANDIDATE_LENGTH && PRINTABLE.test(token) && credentialContext(start)) {
      add(token, start, 0, 'keyword')
    } else {
      // Not a candidate as a whole (e.g. a URL): rescan inside it so a nested
      // `?key=<token>` or `user:<password>` is still found.
      assignRe.lastIndex = m.index + 1
    }
  }

  for (const source of [URL_PASSWORD, ELEMENT_TEXT, FLAG_VALUE]) {
    for (const u of text.matchAll(source)) {
      const start = u.index + u[1].length
      if (!REFERENCE.test(u[2]) && PRINTABLE.test(u[2]) && (source === URL_PASSWORD || credentialContext(start))) {
        add(u[2], start, 0, 'keyword')
      }
    }
  }

  return out.sort((a, b) => a.start - b.start || a.end - b.end)
}

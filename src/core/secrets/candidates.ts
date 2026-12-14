import { identifierHint, LOOK_BEHIND } from './contextFeatures'
import { REFERENCE, URL_PASSWORD } from './rules'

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
 *                   the password inside a URL, the
 *                   text of such an XML element or the value of such a flag
 *
 * A literal that mixes letters, digits and symbols like a generated key (Django's
 * SECRET_KEY) or a password (`Maple42!river`) is proposed whole, even without a
 * telling identifier.
 * Of `name=value` inside one token only the value is proposed, and strings that
 * are public by definition (pinned commits, constants of specifications, invitations) never are.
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
/** The same inside a longer text, long enough to be proposed. */
const SHAPED_RUN = /[A-Za-z0-9+/=_.~-]{16,}/g
/** Any printable, non-space ASCII (used only behind a credential identifier). */
const PRINTABLE = /^[\x21-\x7e]+$/

export const CREDENTIAL_IDENTIFIER =
  /(pass(word|wd|phrase)?|pwd|secret|token|api[-_]?key|apikey|access[-_]?key|auth|credential|private[-_]?key|client[-_]?secret|bearer|session[-_]?key|signing[-_]?key|webhook|conn(ection)?[-_]?str)/i

const QUOTE_OF: Record<string, QuoteKind> = { '"': 1, "'": 2, '`': 3 }

/** Length range and code-like patterns for symbol-rich literals proposed without any context. */
const MIN_SYMBOL_LITERAL = 20
const MAX_SYMBOL_LITERAL = 128
const CODE_LIKE = /:\/\/|\$\{|\{\{|<\/|=>|&&|\|\||\(\)|\\[nrtxu0"'\\]|%[sdvq]|&[a-z]+[=;]|\.\*/
/** What remains code in a literal with so many different symbols that the patterns above match by chance. */
const CERTAIN_CODE = /:\/\/|\$\{|\{\{|<\/|=>|\\/
const SYMBOL = /[^A-Za-z0-9]/g

/** True for a printable literal that looks generated: several symbols, digits and letters, high diversity. */
function looksGenerated(s: string): boolean {
  if (s.length < MIN_SYMBOL_LITERAL || s.length > MAX_SYMBOL_LITERAL || !PRINTABLE.test(s)) return false
  const symbols = new Set(s.match(SYMBOL)).size
  const keyLike = s.length >= 40 && symbols >= 6
  if ((keyLike ? CERTAIN_CODE : CODE_LIKE).test(s)) return false
  return (
    symbols >= 4 &&
    /[0-9]/.test(s) &&
    /[A-Za-z]/.test(s) &&
    new Set(s).size >= s.length * 0.45 &&
    !(keyLike ? /[A-Za-z]{11}/ : /[A-Za-z]{7}/).test(s)
  )
}

/** `react@18.2.0`, `demo@^1.0`, `user@host.example`: a package with its version, or an address. */
const AT_ADDRESS = /^[\w./+-]+@(?:[\^~=!<>v]*\d[\w.+-]*|[\w-]+\.[\w.-]+)$/
/** True for a word that meets the usual password rules: letters, digits and one of the usual symbols within it. */
const looksLikePassword = (s: string): boolean =>
  s.length >= 10 &&
  s.length <= 24 &&
  PRINTABLE.test(s) &&
  /[A-Za-z]/.test(s) &&
  /[0-9]/.test(s) &&
  /[!@#$%^&*?~]/.test(s) &&
  !/[(){}[\]<>\\,;:|/]/.test(s) &&
  !CODE_LIKE.test(s) &&
  !AT_ADDRESS.test(s)

/**
 * The one value on a line: a YAML list item, or all of an unquoted `KEY=value` without spaces.
 * Group 1 is everything before the value, group 2 the value.
 */
const BARE_LINE = /^([ \t]*(?:-[ \t]+|(?:(?:export|ENV|ARG)[ \t]+)?[A-Za-z_][\w.-]{0,80}[ \t]*[=:][ \t]*))([^\s'"`]{16,512})[ \t]*$/gm
/** A credential in an HTTP header; groups as above. */
const AUTH_HEADER = /(\b(?:Bearer|Basic) +)([^\s'"`<>\\]{8,512})/g
/** Text of an XML element, `<password>…</password>`; groups as above. */
const ELEMENT_TEXT = /(<[A-Za-z_][\w.-]*(?:\s[^<>]{0,120})?>)([^<>\s]{8,512})(?=<\/)/g
const LETTER_AND_DIGIT = /[A-Za-z].*[0-9]|[0-9].*[A-Za-z]/
/** Value of a command-line flag, `--password …`; groups as above. `--password=…` is an assignment. */
const FLAG_VALUE = /(--(?<=(?:^|\s)--)[A-Za-z][\w-]{0,40}[ \t]+)([^\s'"`-][^\s'"`]{7,511})/g

/** `name=value` inside one token (`:_authToken=…` in .npmrc, `"session=…"`); group 1 is everything before the value. */
const NAMED_VALUE = /^((?:[A-Za-z_][\w.-]*=)+)[^=]/
/** An unquoted call such as `base64.b64decode(key`: code that yields the value, not the value. */
const CALL = /^[A-Za-z_]\w*(?:\.\w+)+\(/
/** A full commit hash; behind `ref:` or `git checkout` it is public by definition. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
/**
 * Directly before a pinned commit, on the same line: `ref: <sha>`, `rev = "<sha>"`,
 * `git checkout <sha>`, `pkg.git#<sha>`, `uses: owner/action@<sha>`.
 */
export const GIT_REF =
  /(?:\b(?:ref|reference|rev|revision|commit|commit_?(?:id|sha|hash)|git_?(?:head|sha|ref|commit)|target_?commitish)\b['"]?[ \t]*(?::|=|=>)?[ \t]*['"`]?|\bgit[ \t]+(?:checkout|cherry-pick|reset[ \t]+--hard|revert|show)[ \t]+['"]?|\buses:[ \t]*['"]?[\w./-]{1,60}@|\.git[@#]|\/(?:commit|tree|blob)\/)$/i
const GIT_REF_BEHIND = 80

const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
/** `Guid("…")`; together with `{…}` the notation .NET and the Windows registry use for names of things. */
const GUID_CALL = /\bGuid\w*\(\s*"$/i
/** W3C trace context: version, trace, parent, flags. Sent in the clear with every request. */
const TRACE_PARENT = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/
/** Directly before the code of an invitation to a Slack workspace: a link made to be published. */
const INVITATION = 'shared_invite/'

/** Printed in specifications and textbooks, so in use everywhere and never secret. */
const PUBLIC_VALUES = new Set([
  '258EAFA5-E914-47DA-95CA-C5AB0DC85B11', // WebSocket handshake GUID (RFC 6455)
  'dGhlIHNhbXBsZSBub25jZQ==', // its example nonce
  's3pPLMBiTxaQ9kYGzzhZRbK+xOo=', // and the answer to it
  // MD5, SHA-1 and SHA-256 of the empty string and of "abc"
  'd41d8cd98f00b204e9800998ecf8427e',
  'da39a3ee5e6b4b0d3255bfef95601890afd80709',
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  '900150983cd24fb0d6963f7d28e17f72',
  'a9993e364706816aba3e25717850c26c9cd0d89d',
  'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
])

/**
 * At most MAX_CANDIDATES_PER_FILE candidates, in file order. A file with more keeps those behind a
 * credential name first; `onDropped` receives the number left out.
 */
export function extractCandidates(text: string, onDropped?: (count: number) => void): Candidate[] {
  const out: Candidate[] = []
  const seen = new Set<string>()

  const add = (token: string, start: number, quote: QuoteKind, origin: CandidateOrigin): void => {
    if (token.length > MAX_CANDIDATE_LENGTH || PUBLIC_VALUES.has(token) || TRACE_PARENT.test(token)) return
    if (token.includes(INVITATION) || text.startsWith(INVITATION, start - INVITATION.length)) return
    if (GUID.test(token)) {
      const before = text.slice(Math.max(0, start - GIT_REF_BEHIND), start)
      const named = (before.endsWith('{') && text[start + token.length] === '}') || GUID_CALL.test(before)
      if (named && !CREDENTIAL_IDENTIFIER.test(before.slice(-24))) return
    }
    if (COMMIT.test(token)) {
      // A credential word beside it wins: `secret.revision = "…"` may hold a key.
      const before = text.slice(Math.max(0, start - GIT_REF_BEHIND), start)
      if (GIT_REF.test(before) && !CREDENTIAL_IDENTIFIER.test(before.slice(-24))) return
    }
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

  /**
   * Proposes a secret-shaped token. Of `name=value` only the value, unless the whole is assigned to a
   * credential or the value is too short to be proposed without a credential name.
   */
  const addShaped = (token: string, start: number, quote: QuoteKind, origin: CandidateOrigin): void => {
    if (token.length > MAX_CANDIDATE_LENGTH) return
    const name = NAMED_VALUE.exec(token)?.[1] ?? ''
    const value = token.slice(name.length)
    const long = value.length >= MIN_CANDIDATE_LENGTH
    if (name === '' || (!CREDENTIAL_IDENTIFIER.test(name) && (!long || credentialContext(start)))) add(token, start, quote, origin)
    if (name !== '' && long) add(value, start + name.length, quote, origin)
  }

  const stringRe = /"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`\r\n]*)`/g
  let m: RegExpExecArray | null
  while ((m = stringRe.exec(text))) {
    const content = m[1] ?? m[2] ?? m[3] ?? ''
    const quote = QUOTE_OF[m[0][0]]
    const start = m.index + 1
    if (content.length >= MIN_CANDIDATE_LENGTH && TOKEN_SHAPE.test(content)) {
      addShaped(content, start, quote, 'string')
      continue
    }
    if (content.length >= MIN_KEYWORD_CANDIDATE_LENGTH && PRINTABLE.test(content) && credentialContext(start)) {
      add(content, start, quote, 'keyword')
      continue
    }
    if (looksGenerated(content) || looksLikePassword(content)) add(content, start, quote, 'string')
    // Otherwise propose each maximal secret-shaped run inside the literal:
    // "Bearer <token>", "postgres://user:<password>@host", "data:...;base64,<payload>".
    for (const p of content.matchAll(SHAPED_RUN)) addShaped(p[0], start + p.index, quote, 'string')
  }

  // Bounded, because the search goes on inside a token: an endless `a=b=a=b` would be read again from every `=`.
  const assignRe = new RegExp(`[:=][ \\t]{0,40}([^\\s'"\`,;)}\\]]{1,${MAX_CANDIDATE_LENGTH + 1}})`, 'g')
  while ((m = assignRe.exec(text))) {
    const token = m[1]
    const start = m.index + m[0].length - token.length
    if (token.length >= MIN_CANDIDATE_LENGTH && TOKEN_SHAPE.test(token)) {
      addShaped(token, start, 0, 'assignment')
      // A shorter value behind a credential name is the `keyword` case: look at it on its own.
      if (NAMED_VALUE.test(token)) assignRe.lastIndex = m.index + 1
    } else if (token.length >= MIN_KEYWORD_CANDIDATE_LENGTH && PRINTABLE.test(token) && !CALL.test(token) && credentialContext(start)) {
      add(token, start, 0, 'keyword')
    } else if (looksLikePassword(token)) {
      add(token, start, 0, 'assignment')
    } else {
      // Not a candidate as a whole (e.g. a URL): rescan inside it so a nested
      // `?key=<token>` or `user:<password>` is still found.
      assignRe.lastIndex = m.index + 1
    }
  }

  // Values without quotes, read like the contents of a literal. Plain words are left out here.
  for (const source of [BARE_LINE, ELEMENT_TEXT]) {
    for (const u of text.matchAll(source)) {
      const start = u.index + u[1].length
      if (/^[A-Za-z_][\w.-]*\(/.test(u[2])) continue // code, e.g. `var(--brand-1);`
      if (looksGenerated(u[2]) || looksLikePassword(u[2])) add(u[2], start, 0, 'string')
      for (const p of u[2].matchAll(SHAPED_RUN)) {
        if (LETTER_AND_DIGIT.test(p[0])) addShaped(p[0], start + p.index, 0, 'string')
      }
    }
  }

  for (const u of text.matchAll(AUTH_HEADER)) {
    if (LETTER_AND_DIGIT.test(u[2]) && !REFERENCE.test(u[2]) && PRINTABLE.test(u[2])) add(u[2], u.index + u[1].length, 0, 'keyword')
  }

  for (const source of [URL_PASSWORD, ELEMENT_TEXT, FLAG_VALUE]) {
    for (const u of text.matchAll(source)) {
      const start = u.index + u[1].length
      if (!REFERENCE.test(u[2]) && PRINTABLE.test(u[2]) && (source === URL_PASSWORD || credentialContext(start))) {
        add(u[2], start, 0, 'keyword')
      }
    }
  }

  out.sort((a, b) => a.start - b.start || a.end - b.end)
  if (out.length <= MAX_CANDIDATES_PER_FILE) return out
  onDropped?.(out.length - MAX_CANDIDATES_PER_FILE)
  const named = out.map((c) => c.origin === 'keyword' || credentialContext(c.start))
  let spare = MAX_CANDIDATES_PER_FILE - Math.min(MAX_CANDIDATES_PER_FILE, named.filter(Boolean).length)
  return out.filter((_, i) => named[i] || spare-- > 0).slice(0, MAX_CANDIDATES_PER_FILE)
}

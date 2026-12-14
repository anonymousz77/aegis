import type { Candidate } from './candidates'
import { CREDENTIAL_IDENTIFIER, GIT_REF } from './candidates'
import { DOWNGRADE_KEYWORDS, identifierHint, isCommentLine, isTestFilePath } from './contextFeatures'
import { shannonEntropy } from './entropy'

/**
 * Stage-2 feature schema — the single source of truth for training and
 * serving (ADR-0002). The Python pipeline obtains features by running this
 * exact code through `out/ml/featurize.cjs`. Changing any feature requires
 * bumping FEATURE_SCHEMA_VERSION and retraining; the runtime refuses a model
 * whose schema version or feature names differ.
 *
 * Every feature is provider-agnostic: none encodes a vendor prefix or which
 * rule matched, so the classifier can generalise to unseen providers (G2).
 */
export const FEATURE_SCHEMA_VERSION = 8

export const FEATURE_NAMES = [
  // token shape
  'len',
  'len_log2',
  'entropy',
  'entropy_norm',
  'distinct_ratio',
  'frac_upper',
  'frac_lower',
  'frac_digit',
  'frac_symbol',
  'charset_hex',
  'charset_base64',
  'charset_base64url',
  'charset_alnum',
  'has_prefix_shape',
  'prefix_len',
  'n_segments',
  'max_segment_len',
  'longest_same_run',
  'longest_digit_run',
  'longest_alpha_run',
  'case_transition_ratio',
  'letter_digit_transition_ratio',
  'vowel_ratio',
  'common_bigram_ratio',
  'trigram_uniqueness',
  'is_uuid',
  'is_hex_hash_len',
  'looks_like_version',
  'looks_like_path',
  'looks_like_jwt',
  'has_padding',
  'single_case',
  'digits_only',
  'placeholder_like',
  'word_segment_frac',
  'sequential_run',
  // context
  'ident_present',
  'ident_credential',
  'ident_benign',
  'ident_downgrade',
  'line_credential_kw',
  'line_benign_kw',
  'in_comment',
  'in_url',
  'path_test',
  'path_lockfile',
  'path_docs',
  'path_config',
  'path_env',
  'path_minified',
  'path_source',
  'prefix_integrity',
  'in_data_uri',
  'quote_kind',
  'origin_keyword',
  'origin_assignment',
  'line_len_log2',
  'candidates_on_line',
  'token_repeats',
  // context added in schema v3
  'same_shape_log2',
  'same_shape_frac',
  'file_candidates_log2',
  'blob_neighbours',
  'pem_public',
  'pem_private',
  'ident_credential_tail',
  'line_assert_kw',
  'line_codec_kw',
  'near_credential_kw',
  'path_data',
  // context added in schema v4
  'git_ref_ctx',
  // schema v7: passwords in URLs are the model's decision
  'in_url_password',
  'url_host_local',
  'url_password_is_user',
  'default_password',
  // schema v8: more signs that a random-looking value is public
  'ident_public',
  'is_map_key',
  'file_extension',
  'decoded_text',
] as const

export type FeatureName = (typeof FEATURE_NAMES)[number]
export const FEATURE_COUNT = FEATURE_NAMES.length

const COMMON_BIGRAMS = new Set(
  'th he in er an re on at en nd ti es or te of ed is it al ar st to nt ng se ha as ou io le ve co me de hi ri ro ic ne ea ra ce li ch ll be ma si om ur'.split(
    ' '
  )
)
const VOWELS = new Set(['a', 'e', 'i', 'o', 'u'])

const BENIGN_IDENTIFIER =
  /(hash|sha\d*|md5|checksum|digest|integrity|etag|uuid|guid|nonce|hex|colou?r|version|commit|rev(ision)?|fingerprint|id$|_id\b|key[-_]?id|public[-_]?key|resolved|url|uri|path|file|name|class|style|mime|locale|lang)/i
const LINE_CREDENTIAL = CREDENTIAL_IDENTIFIER
const NEAR_CREDENTIAL = /(passw|pwd|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|credential|auth)/i
const LINE_ASSERT = /\b(assert\w*|expect\w*|should\w*|verify\w*|equals?|to_?eq\w*)\b/i
const LINE_CODEC = /(decode|encode|hex|base64|hash|digest|checksum|signature|fingerprint|certificate|\bcert\b)/i
/** Last word of an identifier that names the credential itself (`apiKey`), not something about it (`tokenType`). */
const CREDENTIAL_TAIL =
  /^(key|keys|secret|secrets|token|tokens|password|passwords|passwd|passphrase|pwd|pass|pat|credential|credentials|creds|bearer|apikey|dsn)$/
/**
 * Last word of an identifier for something that is shown, stored or sent in the clear: `projectId`,
 * `boundary`, `BASE62_ALPHABET`. Found by counting which names open-source projects give to
 * random-looking values; neutral ones (`value`, `data`, `header`) say nothing and are left out.
 */
const PUBLIC_TAIL = new Set(
  (
    'id ids uid uuid guid oid sid sha md hash digest checksum sum etag fingerprint commit revision rev reference ref version ' +
    'project device trace traceparent span container image asset icon instance node pod cluster namespace region zone arn account tenant subscription ' +
    'alphabet charset chars characters letters pattern regex regexp format type suite suites cipher algorithm toolchain target triple ' +
    'slug title label message msg email mail host hostname domain date time timestamp number count size range length ' +
    'signature sig mac opaque cursor before after branch tag build snapshot parent tree blob ' +
    'expected expect actual query user username login href src link location path file filename url uri boundary nonce serial locale lang'
  ).split(' ')
)
const DATA_EXT = new Set(['.snap', '.svg', '.csv', '.tsv', '.map', '.har', '.ipynb', '.lock', '.sum', '.po', '.pot', '.dat'])
const LINE_BENIGN = /(integrity|sha\d+|sha-\d+|hash|checksum|digest|resolved|version|commit|uuid|guid|etag|fingerprint)/i
const PLACEHOLDER =
  /(x{4,}|\*{3,}|your[-_ ]?|example|sample|dummy|placeholder|changeme|change[-_]me|replace[-_]?me|insert[-_]|redacted|<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\}|%\([^)]*\)s|^\$[A-Z_]+$|0{8,}|1234567)/i

/** `://user:` directly before a token that an `@` follows; group 1 is the user. */
const URL_USER = /:\/\/([^\s:@/?#'"`<>\\]{0,64}):$/
/** Hosts that only exist in examples or on the developer's own machine. */
const LOCAL_HOST =
  /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|(?:my|your|some)?-?(?:host|hostname|server|domain|ip|address)\d*|(?:[\w-]+\.)*(?:example|test|invalid|localhost|foo|bar)(?:\.(?:com|org|net|dev|io))?)(?![\w.-])/i
/** Passwords of examples and default installations, whatever number or mark follows. */
const DEFAULT_PASSWORD =
  /^(?:my|your|the|some|db|super|test)?[-_]?(?:p[a@][s$][s$](?:w[o0]?r?d|phrase)?|pwd|s[e3]cr[e3]t|admin|administrator|root|user(?:name)?|guest|test(?:ing)?|demo|default|postgres|mysql|redis|mongo|rabbitmq|changeme|change[-_]?it|letmein|qwerty|welcome|foo(?:bar)?|bar|baz|abc|token|hunter)[-_]?(?:p[a@][s$][s$](?:w[o0]?r?d)?|pwd|s[e3]cr[e3]t|key)?[\d!@#$*?.]{0,6}$/i

const FILE_EXTENSION =
  /\.(?:png|jpe?g|gif|svg|webp|ico|(?:geo)?json|xml|html?|s?css|[cm]?[jt]s|[jt]sx|map|mdx?|txt|ya?ml|toml|csv|pdf|zip|t?gz|tar|jar|war|whl|dll|exe|so|dylib|ipa|apk|aab|deb|rpm|php|py|rb|go|rs|java|kt|cs|swift|[ch](?:pp)?|sh|sql|log|lock|pem|crt|cer|key|pub|wasm|woff2?|ttf|mp[34]|wav|proto|tmpl|snap)$/i
/** Directly behind a token that names an entry: `"…": 1`, `'…' => 1`, `map["…"] = 1`. */
const KEY_END = /^['"`](?:[ \t]{0,4}(?:=>|:)|\][ \t]{0,4}=(?!=))/
/** `live ? "…" : "…"` is a choice between two values. */
const CHOICE = /\?[ \t]{0,4}['"`]$/

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'go.sum',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'gemfile.lock',
  'composer.lock',
  'mix.lock',
  'packages.lock.json',
  'flake.lock',
  'uv.lock',
  'pdm.lock',
  'gradle.lockfile',
])
const DOC_EXT = new Set(['.md', '.mdx', '.rst', '.txt', '.adoc'])
const CONFIG_EXT = new Set([
  '.env',
  '.yaml',
  '.yml',
  '.json',
  '.toml',
  '.ini',
  '.properties',
  '.conf',
  '.cfg',
  '.xml',
  '.tf',
  '.tfvars',
  '.hcl',
  '.plist',
])
const SOURCE_EXT = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.java',
  '.kt',
  '.rb',
  '.php',
  '.cs',
  '.rs',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.swift',
  '.scala',
  '.sh',
  '.bash',
  '.ps1',
  '.lua',
  '.dart',
  '.vue',
  '.svelte',
])

function basename(p: string): string {
  const parts = p.split(/[\\/]/)
  return (parts[parts.length - 1] ?? '').toLowerCase()
}

function extname(name: string): string {
  const i = name.lastIndexOf('.')
  return i <= 0 ? '' : name.slice(i)
}

export interface PathFeatures {
  test: number
  lockfile: number
  docs: number
  config: number
  env: number
  minified: number
  data: number
  source: number
}

export function pathFeatures(filePath: string): PathFeatures {
  const name = basename(filePath)
  const ext = extname(name)
  const env = name === '.env' || name.startsWith('.env.') || name.endsWith('.env') ? 1 : 0
  return {
    test: isTestFilePath(filePath) ? 1 : 0,
    lockfile: LOCKFILE_NAMES.has(name) || ext === '.lock' ? 1 : 0,
    docs: DOC_EXT.has(ext) ? 1 : 0,
    config: CONFIG_EXT.has(ext) || env ? 1 : 0,
    env,
    minified: /\.min\.(js|css|mjs)$/.test(name) ? 1 : 0,
    data: DATA_EXT.has(ext) || LOCKFILE_NAMES.has(name) ? 1 : 0,
    source: SOURCE_EXT.has(ext) ? 1 : 0,
  }
}

/** Longest run of identical consecutive characters. */
function longestSameRun(token: string): number {
  let best = 0
  let cur = 0
  for (let i = 0; i < token.length; i++) {
    cur = i > 0 && token[i] === token[i - 1] ? cur + 1 : 1
    if (cur > best) best = cur
  }
  return best
}

/** Longest run of consecutive characters satisfying `pred`. */
function longestClassRun(token: string, pred: (c: string) => boolean): number {
  let best = 0
  let cur = 0
  for (const c of token) {
    cur = pred(c) ? cur + 1 : 0
    if (cur > best) best = cur
  }
  return best
}

const isUpper = (c: string): boolean => c >= 'A' && c <= 'Z'
const isLower = (c: string): boolean => c >= 'a' && c <= 'z'
const isDigit = (c: string): boolean => c >= '0' && c <= '9'
const isLetter = (c: string): boolean => isUpper(c) || isLower(c)

/** Splits camelCase, snake_case, kebab-case and dotted names into words. */
function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
}

/** Share of the token made of pronounceable words (identifiers, slugs), 0 for random text. */
function wordSegmentFraction(token: string): number {
  let covered = 0
  for (const w of words(token)) {
    if (w.length < 3 || !/^[A-Za-z]+$/.test(w)) continue
    const lower = w.toLowerCase()
    const vowels = (lower.match(/[aeiouy]/g) ?? []).length / w.length
    if (vowels >= 0.2 && vowels <= 0.75 && !/[^aeiouy]{5}/.test(lower)) covered += w.length
  }
  const alnum = token.replace(/[^A-Za-z0-9]/g, '').length
  return alnum > 0 ? covered / alnum : 0
}

/** Longest run of consecutive code points, ascending or descending ("ABCDEF", "987654"). */
function sequentialRun(token: string): number {
  let best = token.length > 0 ? 1 : 0
  let up = 1
  let down = 1
  for (let i = 1; i < token.length; i++) {
    const d = token.charCodeAt(i) - token.charCodeAt(i - 1)
    up = d === 1 ? up + 1 : 1
    down = d === -1 ? down + 1 : 1
    best = Math.max(best, up, down)
  }
  return best
}

/** Length and character class: tokens sharing it look alike (IDs, hashes, encoded rows). */
function shapeKey(token: string): string {
  const cls = /^[0-9a-fA-F]+$/.test(token) ? 'h' : /^[A-Za-z0-9]+$/.test(token) ? 'a' : /^[A-Za-z0-9+/=]+$/.test(token) ? 'b' : 'o'
  return `${cls}${token.length}`
}

const isBlobLine = (token: string): boolean => token.length >= 40 && /^[A-Za-z0-9+/=]+$/.test(token)

/** Every PEM block, from its header to the footer of the same name. A header alone opens nothing. */
function pemBlocks(text: string): Array<{ from: number; to: number; private: boolean }> {
  if (!text.includes('-----BEGIN ')) return []
  const blocks: Array<{ from: number; to: number; private: boolean }> = []
  let open: { at: number; label: string } | null = null
  for (const m of text.matchAll(/-----(BEGIN|END) ([A-Z0-9 ]+)-----/g)) {
    if (m[1] === 'BEGIN') open = { at: m.index, label: m[2] }
    else {
      if (open?.label === m[2]) blocks.push({ from: open.at, to: m.index, private: m[2].includes('PRIVATE') })
      open = null
    }
  }
  return blocks
}

/** True when the identifier's last word names something public. */
function namesPublic(ident: string): boolean {
  const w = words(ident)
    .map((x) => x.toLowerCase().replace(/(?<=[a-z])\d+$/, ''))
    .filter((x) => !/^\d+$/.test(x))
  return PUBLIC_TAIL.has(w[w.length - 1] ?? '')
}

const BASE64_VALUE = new Map([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].map((c, i) => [c, i]))
BASE64_VALUE.set('-', 62).set('_', 63)

/** Share of printable characters in what a base64 token decodes to: 1 for encoded text, about 0.37 for random bytes. */
function decodedTextShare(token: string): number {
  if (!/^[A-Za-z0-9+/_-]{8,}={0,2}$/.test(token)) return 0
  let bits = 0
  let held = 0
  let bytes = 0
  let printable = 0
  for (const c of token.slice(0, 128)) {
    const v = BASE64_VALUE.get(c)
    if (v === undefined) break
    held = ((held << 6) | v) & 0xfff
    bits += 6
    if (bits < 8) continue
    bits -= 8
    const byte = (held >> bits) & 0xff
    bytes++
    if ((byte >= 0x20 && byte < 0x7f) || byte === 0x0a || byte === 0x0d || byte === 0x09) printable++
  }
  return printable / bytes
}

/** True when the identifier's last meaningful word names a credential. */
function namesCredential(ident: string): boolean {
  // `apiKey2` and `password1` are as telling as `apiKey` and `password`.
  const w = words(ident).map((x) => x.toLowerCase().replace(/(?<=[a-z])\d+$/, ''))
  while (w.length > 1 && /^(\d+|v\d+|base|value|str|string|env|default|prod|production|dev|test|old|new)$/.test(w[w.length - 1])) w.pop()
  const last = w[w.length - 1] ?? ''
  if (!CREDENTIAL_TAIL.test(last)) return false
  // "key" alone is an identifier for anything: it needs a credential-ish qualifier.
  if (last === 'key' || last === 'keys') {
    return w.length > 1 && !/^(primary|foreign|cache|sort|partition|public|object|map|row|dict|json|query|route|react|index|unique|group)$/.test(w[w.length - 2])
  }
  return true
}

/** Pure token-shape features (no context). Exported for tests and the browser demo. */
export function tokenFeatures(token: string): number[] {
  const len = token.length
  let upper = 0
  let lower = 0
  let digit = 0
  let caseTransitions = 0
  let ldTransitions = 0
  let vowels = 0
  let letters = 0
  for (let i = 0; i < len; i++) {
    const c = token[i]
    if (isUpper(c)) upper++
    else if (isLower(c)) lower++
    else if (isDigit(c)) digit++
    if (isLetter(c)) {
      letters++
      if (VOWELS.has(c.toLowerCase())) vowels++
    }
    if (i > 0) {
      const p = token[i - 1]
      if ((isUpper(p) && isLower(c)) || (isLower(p) && isUpper(c))) caseTransitions++
      if ((isLetter(p) && isDigit(c)) || (isDigit(p) && isLetter(c))) ldTransitions++
    }
  }
  const symbol = len - upper - lower - digit
  const distinct = new Set(token).size
  const entropy = shannonEntropy(token)

  const hex = /^[0-9a-fA-F]+$/.test(token)
  const alnum = /^[A-Za-z0-9]+$/.test(token)
  const base64 = !alnum && /^[A-Za-z0-9+/]+={0,2}$/.test(token)
  const base64url = !alnum && !base64 && /^[A-Za-z0-9_-]+$/.test(token)
  const alphabet = hex ? 16 : alnum ? 62 : base64 || base64url ? 64 : 85
  const maxEntropy = Math.log2(Math.max(2, Math.min(len, alphabet)))

  const prefix = /^([A-Za-z]{2,10})[_.-]/.exec(token)
  const segments = token.split(/[_.\-~]/).filter((s) => s.length > 0)
  const maxSeg = segments.reduce((m, s) => Math.max(m, s.length), 0)

  const lowerTok = token.toLowerCase()
  let bigrams = 0
  let common = 0
  for (let i = 0; i + 1 < lowerTok.length; i++) {
    const a = lowerTok[i]
    const b = lowerTok[i + 1]
    if (isLower(a) && isLower(b)) {
      bigrams++
      if (COMMON_BIGRAMS.has(a + b)) common++
    }
  }
  const trigrams = new Set<string>()
  for (let i = 0; i + 2 < len; i++) trigrams.add(token.slice(i, i + 3))
  const trigramTotal = Math.max(1, len - 2)

  return [
    len,
    Math.log2(len + 1),
    entropy,
    maxEntropy > 0 ? entropy / maxEntropy : 0,
    distinct / len,
    upper / len,
    lower / len,
    digit / len,
    symbol / len,
    hex ? 1 : 0,
    base64 ? 1 : 0,
    base64url ? 1 : 0,
    alnum ? 1 : 0,
    prefix ? 1 : 0,
    prefix ? prefix[1].length : 0,
    segments.length,
    maxSeg,
    longestSameRun(token),
    longestClassRun(token, isDigit),
    longestClassRun(token, isLetter),
    caseTransitions / len,
    ldTransitions / len,
    letters > 0 ? vowels / letters : 0,
    bigrams > 0 ? common / bigrams : 0,
    trigrams.size / trigramTotal,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token) ? 1 : 0,
    hex && [32, 40, 56, 64, 96, 128].includes(len) ? 1 : 0,
    /^v?\d+(\.\d+){1,3}([-+][\w.]+)?$/.test(token) ? 1 : 0,
    /^(\.{0,2}\/|[\w-]+\/[\w./-]+$)/.test(token) && token.includes('/') && !base64 ? 1 : 0,
    /^ey[A-Za-z0-9_-]+\.ey[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(token) ? 1 : 0,
    token.endsWith('=') ? 1 : 0,
    letters > 0 && (upper === 0 || lower === 0) ? 1 : 0,
    digit === len ? 1 : 0,
    PLACEHOLDER.test(token) ? 1 : 0,
    wordSegmentFraction(token),
    sequentialRun(token),
  ]
}

interface LineIndex {
  starts: number[]
}

function buildLineIndex(text: string): LineIndex {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  return { starts }
}

/** How much of a line is looked at on each side of a token; minified files have a single line. */
const LINE_WINDOW = 400

const lineEnd = (text: string, index: LineIndex, line: number): number =>
  line + 1 < index.starts.length ? index.starts[line + 1] - 1 : text.length

function lineNumberAt(index: LineIndex, offset: number): number {
  let lo = 0
  let hi = index.starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (index.starts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo
}

function lineText(text: string, index: LineIndex, line: number): string {
  return text.slice(index.starts[line], lineEnd(text, index, line))
}

/**
 * The precision the training data is stored in. Rounding here, for training and
 * scanning alike, matters: a tree compares features with exact split points, so
 * an unrounded value can fall on the other side of a split it was trained on.
 */
const sixDecimals = (v: number): number => Math.round(v * 1e6) / 1e6

/** Cap for `token_repeats`. */
const MAX_TOKEN_REPEATS = 50

/**
 * Computes the feature vector for every candidate of one file. Vectors follow
 * FEATURE_NAMES order and are always finite.
 */
export function featurize(text: string, filePath: string, candidates: readonly Candidate[]): number[][] {
  const pf = pathFeatures(filePath)
  const index = buildLineIndex(text)
  const lines = candidates.map((c) => lineNumberAt(index, c.start))
  const perLine = new Map<number, number>()
  for (const l of lines) perLine.set(l, (perLine.get(l) ?? 0) + 1)
  // Schema v2: repeats are counted among the file's candidates (O(n)), not by
  // rescanning the whole text per candidate, which cost ~0.2 ms per candidate
  // on a 500 KB lockfile.
  const repeats = new Map<string, number>()
  const shapes = new Map<string, number>()
  const blobLines = new Set<number>()
  candidates.forEach((c, i) => {
    repeats.set(c.token, (repeats.get(c.token) ?? 0) + 1)
    const k = shapeKey(c.token)
    shapes.set(k, (shapes.get(k) ?? 0) + 1)
    if (isBlobLine(c.token)) blobLines.add(lines[i])
  })
  const pem = pemBlocks(text)

  return candidates.map((c, i) => {
    const lineStart = index.starts[lines[i]]
    const lineLength = lineEnd(text, index, lines[i]) - lineStart
    const from = Math.max(lineStart, c.start - LINE_WINDOW)
    const line = text.slice(from, Math.min(lineStart + lineLength, c.end + LINE_WINDOW))
    const col = c.start - from
    const lineWithoutToken = line.slice(0, col) + line.slice(col + c.token.length)
    const ident = identifierHint(text, c.start)
    const before = text.slice(Math.max(0, c.start - 80), c.start)
    const urlSpans = [...line.matchAll(/[a-z][a-z0-9+.-]{0,20}:\/\/[^\s'"`<>]+/gi)]
    const inUrl = urlSpans.some((u) => u.index !== undefined && col >= u.index && col < u.index + u[0].length)

    const sameShape = shapes.get(shapeKey(c.token)) ?? 1
    const inPem = pem.find((b) => c.start > b.from && c.start < b.to)
    const neighbours =
      (lines[i] > 0 ? lineText(text, index, lines[i] - 1).slice(0, 300) : '') +
      '\n' +
      (lines[i] + 1 < index.starts.length ? lineText(text, index, lines[i] + 1).slice(0, 300) : '')

    const urlUser = text[c.end] === '@' ? URL_USER.exec(before)?.[1] : undefined

    const context = [
      ident ? 1 : 0,
      ident && CREDENTIAL_IDENTIFIER.test(ident) ? 1 : 0,
      ident && BENIGN_IDENTIFIER.test(ident) ? 1 : 0,
      ident && DOWNGRADE_KEYWORDS.some((k) => ident.toLowerCase().includes(k)) ? 1 : 0,
      LINE_CREDENTIAL.test(lineWithoutToken) ? 1 : 0,
      LINE_BENIGN.test(lineWithoutToken) ? 1 : 0,
      isCommentLine(text.slice(lineStart, Math.min(lineStart + LINE_WINDOW, lineStart + lineLength))) ? 1 : 0,
      inUrl ? 1 : 0,
      pf.test,
      pf.lockfile,
      pf.docs,
      pf.config,
      pf.env,
      pf.minified || lineLength > 500 ? 1 : 0,
      pf.source,
      /(sha(1|256|384|512)-|md5-|h1:|sha(1|256)?:)$/i.test(before) || /^(sha(1|256|384|512)|md5)-/i.test(c.token) ? 1 : 0,
      /;base64,[A-Za-z0-9+/=]*$/.test(before) ? 1 : 0,
      c.quote,
      c.origin === 'keyword' ? 1 : 0,
      c.origin === 'assignment' ? 1 : 0,
      Math.log2(lineLength + 1),
      perLine.get(lines[i]) ?? 1,
      Math.min(MAX_TOKEN_REPEATS, repeats.get(c.token) ?? 1),
      Math.log2(sameShape),
      sameShape / candidates.length,
      Math.log2(candidates.length + 1),
      isBlobLine(c.token) ? Number(blobLines.has(lines[i] - 1)) + Number(blobLines.has(lines[i] + 1)) : 0,
      inPem && !inPem.private ? 1 : 0,
      inPem?.private ? 1 : 0,
      ident && namesCredential(ident) ? 1 : 0,
      LINE_ASSERT.test(lineWithoutToken) ? 1 : 0,
      LINE_CODEC.test(lineWithoutToken) ? 1 : 0,
      NEAR_CREDENTIAL.test(neighbours) ? 1 : 0,
      pf.data,
      GIT_REF.test(before) ? 1 : 0,
      urlUser !== undefined ? 1 : 0,
      urlUser !== undefined && LOCAL_HOST.test(text.slice(c.end + 1, c.end + 81)) ? 1 : 0,
      urlUser !== undefined && urlUser.toLowerCase() === c.token.toLowerCase() ? 1 : 0,
      DEFAULT_PASSWORD.test(c.token) ? 1 : 0,
      ident && namesPublic(ident) ? 1 : 0,
      KEY_END.test(text.slice(c.end, c.end + 8)) && !CHOICE.test(before) ? 1 : 0,
      FILE_EXTENSION.test(c.token) ? 1 : 0,
      decodedTextShare(c.token),
    ]
    return [...tokenFeatures(c.token), ...context].map(sixDecimals)
  })
}

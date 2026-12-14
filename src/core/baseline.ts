/**
 * Baseline and allowlist fingerprints (ADR-0009).
 *
 * `fingerprint = HMAC-SHA256(salt, ruleId + ":" + secret)` with a random
 * 32-byte salt stored in the file. Matching is by fingerprint only, so edits
 * above a baselined secret never resurface it; file and line are kept for
 * humans. The raw secret is never written.
 */
import { hmacSha256Hex, toHex, utf8 } from './hash'

export const BASELINE_VERSION = 1
/** Rule id used for every finding that no vendor rule produced (stage-2 or entropy). */
export const FINGERPRINT_RULE_GENERIC = 'generic'

const HEX64 = /^[0-9a-f]{64}$/
const ISO_DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/
const RULE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
/** A salt or fingerprint line of a baseline or allowlist: random hex, but not a secret. */
const FINGERPRINT_LINE = /^\s*"(salt|fingerprint)": "[0-9a-f]{64}",?$/

export function isFingerprintLine(line: string): boolean {
  return FINGERPRINT_LINE.test(line)
}

export class BaselineError extends Error {
  constructor(message: string) {
    super(`invalid baseline: ${message}`)
    this.name = 'BaselineError'
  }
}

export interface BaselineFinding {
  fingerprint: string
  ruleId: string
  file: string
  line: number
}

export interface BaselineInput {
  ruleId: string | null
  secret: string
  file: string
  line: number
}

export function fingerprintRuleId(f: { ruleId: string | null }): string {
  return f.ruleId ?? FINGERPRINT_RULE_GENERIC
}

export function fingerprint(saltHex: string, ruleId: string, secret: string): string {
  return hmacSha256Hex(hexToBytes(saltHex), utf8(`${ruleId}:${secret}`))
}

/** Source of `n` random bytes. */
export type RandomSource = (n: number) => Uint8Array

/** Web Crypto, which Node 18 does not expose as a global: Node callers inject `node:crypto` instead. */
const webCrypto: RandomSource = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))

export function newSalt(random: RandomSource = webCrypto): string {
  return toHex(random(32))
}

export class Baseline {
  readonly version = BASELINE_VERSION
  private readonly index: Set<string>

  constructor(
    readonly createdAt: string,
    readonly salt: string,
    readonly findings: readonly BaselineFinding[]
  ) {
    this.index = new Set(findings.map((f) => f.fingerprint))
  }

  has(fp: string): boolean {
    return this.index.has(fp)
  }

  /**
   * Whether this finding was accepted. A release may add a rule for a provider whose
   * credentials the model found before: an entry made then has no rule ID and still counts.
   */
  covers(f: { ruleId: string | null; secret: string }): boolean {
    return this.has(this.fingerprintOf(f)) || (f.ruleId !== null && this.has(this.fingerprintOf({ ruleId: null, secret: f.secret })))
  }

  /** Fingerprint of a finding under this baseline's salt. */
  fingerprintOf(f: { ruleId: string | null; secret: string }): string {
    return fingerprint(this.salt, fingerprintRuleId(f), f.secret)
  }
}

export function buildBaseline(entries: readonly BaselineInput[], opts: { salt?: string; createdAt?: string } = {}): Baseline {
  const salt = opts.salt ?? newSalt()
  if (!HEX64.test(salt)) throw new BaselineError('salt must be 32 bytes of lower-case hex')
  const byFp = new Map<string, BaselineFinding>()
  for (const e of entries) {
    const ruleId = fingerprintRuleId(e)
    const fp = fingerprint(salt, ruleId, e.secret)
    if (!byFp.has(fp)) byFp.set(fp, { fingerprint: fp, ruleId, file: e.file, line: e.line })
  }
  const findings = [...byFp.values()].sort(
    (a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.ruleId, b.ruleId) || cmp(a.fingerprint, b.fingerprint)
  )
  return new Baseline(opts.createdAt ?? new Date().toISOString(), salt, findings)
}

/** Returns `b` plus `entries` (fingerprinted under `b`'s salt); existing entries win. */
export function addEntries(b: Baseline, entries: readonly BaselineInput[]): Baseline {
  const byFp = new Map(b.findings.map((f) => [f.fingerprint, f]))
  for (const e of entries) {
    const ruleId = fingerprintRuleId(e)
    const fp = fingerprint(b.salt, ruleId, e.secret)
    if (!byFp.has(fp)) byFp.set(fp, { fingerprint: fp, ruleId, file: e.file, line: e.line })
  }
  return new Baseline(b.createdAt, b.salt, sortFindings([...byFp.values()]))
}

/** Returns `b` plus already fingerprinted findings (which must use `b`'s salt); `b`'s entries win. */
export function withFindings(b: Baseline, findings: readonly BaselineFinding[]): Baseline {
  const byFp = new Map([...findings, ...b.findings].map((f) => [f.fingerprint, f]))
  return new Baseline(b.createdAt, b.salt, sortFindings([...byFp.values()]))
}

const sortFindings = (findings: BaselineFinding[]): BaselineFinding[] =>
  findings.sort(
    (a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.ruleId, b.ruleId) || cmp(a.fingerprint, b.fingerprint)
  )

export function serializeBaseline(b: Baseline): string {
  const doc = { version: b.version, createdAt: b.createdAt, salt: b.salt, findings: b.findings }
  return JSON.stringify(doc, null, 2) + '\n'
}

/** Validates untrusted JSON (a committed file) before use; never evaluates anything in it. */
export function parseBaseline(value: unknown): Baseline {
  const doc = record(value, 'document')
  onlyKeys(doc, ['version', 'createdAt', 'salt', 'findings'], 'document')
  if (doc.version !== BASELINE_VERSION) throw new BaselineError(`unsupported version ${String(doc.version)}`)
  if (typeof doc.createdAt !== 'string' || !ISO_DATE.test(doc.createdAt)) throw new BaselineError('createdAt must be an ISO date')
  if (typeof doc.salt !== 'string' || !HEX64.test(doc.salt)) throw new BaselineError('salt must be 64 hex characters')
  if (!Array.isArray(doc.findings)) throw new BaselineError('findings must be an array')
  const findings = doc.findings.map((raw: unknown, i: number): BaselineFinding => {
    const f = record(raw, `findings[${i}]`)
    onlyKeys(f, ['fingerprint', 'ruleId', 'file', 'line'], `findings[${i}]`)
    if (typeof f.fingerprint !== 'string' || !HEX64.test(f.fingerprint)) {
      throw new BaselineError(`findings[${i}].fingerprint must be 64 hex characters`)
    }
    if (typeof f.ruleId !== 'string' || !RULE_ID.test(f.ruleId)) throw new BaselineError(`findings[${i}].ruleId is not a rule id`)
    if (typeof f.file !== 'string') throw new BaselineError(`findings[${i}].file must be a string`)
    if (!Number.isInteger(f.line) || (f.line as number) < 1) {
      throw new BaselineError(`findings[${i}].line must be a positive integer`)
    }
    return { fingerprint: f.fingerprint, ruleId: f.ruleId, file: f.file, line: f.line as number }
  })
  return new Baseline(doc.createdAt, doc.salt, findings)
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BaselineError(`${what} must be an object`)
  }
  return value as Record<string, unknown>
}

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new BaselineError(`${what} has unknown field "${key}"`)
  }
}

function hexToBytes(hex: string): Uint8Array {
  if (!HEX64.test(hex)) throw new BaselineError('salt must be 64 hex characters')
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

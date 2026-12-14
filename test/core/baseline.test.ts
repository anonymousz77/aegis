import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  BaselineError,
  FINGERPRINT_RULE_GENERIC,
  addEntries,
  buildBaseline,
  fingerprint,
  fingerprintRuleId,
  newSalt,
  parseBaseline,
  serializeBaseline,
  type Baseline,
} from '../../src/core/baseline'

const SALT = 'a'.repeat(64)
const NOW = '2026-12-12T00:00:00.000Z'
// Assembled from parts so no scanner (or push protection) sees a literal token.
const TOKEN = ['ghp', '_', 'x'.repeat(36)].join('')

describe('fingerprint', () => {
  it('is HMAC-SHA256(salt, ruleId + ":" + secret) in hex (ADR-0009)', () => {
    const expected = createHmac('sha256', Buffer.from(SALT, 'hex')).update(`github-pat:${TOKEN}`).digest('hex')
    expect(fingerprint(SALT, 'github-pat', TOKEN)).toBe(expected)
  })

  it('differs per salt and per rule', () => {
    const other = 'b'.repeat(64)
    expect(fingerprint(SALT, 'github-pat', TOKEN)).not.toBe(fingerprint(other, 'github-pat', TOKEN))
    expect(fingerprint(SALT, 'github-pat', TOKEN)).not.toBe(fingerprint(SALT, 'generic', TOKEN))
  })

  it('never contains the secret', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 8, maxLength: 80 }), (secret) => {
        expect(fingerprint(SALT, 'r', secret)).toMatch(/^[0-9a-f]{64}$/)
      })
    )
  })

  it('uses one generic rule id for every non-rule finding so stage-2 on/off keeps fingerprints stable', () => {
    expect(fingerprintRuleId({ ruleId: 'github-pat' })).toBe('github-pat')
    expect(fingerprintRuleId({ ruleId: null })).toBe(FINGERPRINT_RULE_GENERIC)
  })
})

describe('newSalt', () => {
  it('returns 32 random bytes as hex', () => {
    const a = newSalt()
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(newSalt()).not.toBe(a)
  })
})

describe('baseline file', () => {
  const entries = [
    { ruleId: 'github-pat', secret: TOKEN, file: 'src/b.ts', line: 3 },
    { ruleId: null, secret: 'S3cr3tValueThatIsLong', file: 'src/a.ts', line: 10 },
  ]

  it('round-trips through JSON and stores no raw secret', () => {
    const b = buildBaseline(entries, { salt: SALT, createdAt: '2026-12-12T00:00:00.000Z' })
    const json = serializeBaseline(b)
    expect(json).not.toContain(TOKEN)
    expect(json).not.toContain('S3cr3tValueThatIsLong')
    const back = parseBaseline(JSON.parse(json))
    expect(back).toEqual(b)
    expect(back.findings.map((f) => f.file)).toEqual(['src/a.ts', 'src/b.ts']) // sorted for stable diffs
    expect(back.has(fingerprint(SALT, 'github-pat', TOKEN))).toBe(true)
    expect(back.has(fingerprint(SALT, FINGERPRINT_RULE_GENERIC, 'S3cr3tValueThatIsLong'))).toBe(true)
    expect(back.has('0'.repeat(64))).toBe(false)
  })

  it('de-duplicates the same secret found twice', () => {
    const b = buildBaseline([entries[0], { ...entries[0], line: 99 }], { salt: SALT, createdAt: 'x' })
    expect(b.findings).toHaveLength(1)
  })

  it('keeps the salt when rebuilt, so existing fingerprints stay valid', () => {
    const first: Baseline = buildBaseline(entries, { salt: SALT, createdAt: 'x' })
    const second = buildBaseline(entries.slice(0, 1), { salt: first.salt, createdAt: 'y' })
    expect(second.findings[0].fingerprint).toBe(first.findings.find((f) => f.ruleId === 'github-pat')?.fingerprint)
  })

  it.each([
    ['not an object', 42],
    ['wrong version', { version: 2, createdAt: 'x', salt: SALT, findings: [] }],
    ['short salt', { version: 1, createdAt: 'x', salt: 'abcd', findings: [] }],
    ['findings not an array', { version: 1, createdAt: 'x', salt: SALT, findings: {} }],
    ['bad fingerprint', { version: 1, createdAt: 'x', salt: SALT, findings: [{ fingerprint: 'zz', ruleId: 'r', file: 'f', line: 1 }] }],
    ['bad line', { version: 1, createdAt: 'x', salt: SALT, findings: [{ fingerprint: SALT, ruleId: 'r', file: 'f', line: -1 }] }],
    ['free text in createdAt', { version: 1, createdAt: 'hunter2 hunter2', salt: SALT, findings: [] }],
    ['free text in ruleId', { version: 1, createdAt: NOW, salt: SALT, findings: [{ fingerprint: SALT, ruleId: 'a b', file: 'f', line: 1 }] }],
    ['unknown top-level key', JSON.parse(`{"version":1,"createdAt":"x","salt":"${SALT}","findings":[],"__proto__":{"x":1}}`)],
    ['unknown finding key', { version: 1, createdAt: 'x', salt: SALT, findings: [{ fingerprint: SALT, ruleId: 'r', file: 'f', line: 1, secret: 'raw' }] }],
  ])('rejects %s', (_name, value) => {
    expect(() => parseBaseline(value)).toThrow(BaselineError)
  })
})

describe('addEntries', () => {
  it('adds new fingerprints under the existing salt, keeping old ones and the creation time', () => {
    const first = buildBaseline([{ ruleId: 'github-pat', secret: TOKEN, file: 'a.ts', line: 1 }], { salt: SALT, createdAt: 't0' })
    const next = addEntries(first, [
      { ruleId: 'github-pat', secret: TOKEN, file: 'moved.ts', line: 9 },
      { ruleId: null, secret: 'AnotherLongSecretValue1', file: 'b.ts', line: 2 },
    ])
    expect(next.salt).toBe(SALT)
    expect(next.createdAt).toBe('t0')
    expect(next.findings).toHaveLength(2)
    expect(next.findings.find((f) => f.ruleId === 'github-pat')?.file).toBe('a.ts')
    expect(next.has(fingerprint(SALT, FINGERPRINT_RULE_GENERIC, 'AnotherLongSecretValue1'))).toBe(true)
  })
})

describe('an accepted finding', () => {
  it('stays accepted when a later release knows its vendor', () => {
    const found = buildBaseline([{ ruleId: null, secret: TOKEN, file: 'a.ts', line: 1 }], { salt: SALT, createdAt: NOW })
    expect(found.covers({ ruleId: null, secret: TOKEN })).toBe(true)
    expect(found.covers({ ruleId: 'github-pat', secret: TOKEN })).toBe(true)
    expect(found.covers({ ruleId: 'github-pat', secret: `${TOKEN}y` })).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import { parseArgs, processRecord, ruleSpans } from '../../src/ml/featurize'
import { FAKE_GITHUB_PAT, FAKE_HIGH_ENTROPY_TOKEN } from '../helpers/fakeSecrets'
import { FEATURE_COUNT } from '../../src/core/secrets/features'

const text = `t = "${FAKE_GITHUB_PAT}"\nh = "${FAKE_HIGH_ENTROPY_TOKEN}"\nshort = "ab"`
const start = text.indexOf(FAKE_GITHUB_PAT)
const missStart = text.indexOf('"ab"') + 1
const record = {
  id: 'r1',
  path: '/repo/a.py',
  text,
  positives: [
    { start, end: start + FAKE_GITHUB_PAT.length, family: 'vcs', format: 'github_pat' },
    { start: missStart, end: missStart + 2, family: 'generic', format: 'password' },
  ],
}

describe('featurize service', () => {
  it('labels candidates overlapping a positive, flags rule and stage-1 overlap, reports misses', () => {
    const out = processRecord(record).map((l) => JSON.parse(l))
    const cands = out.filter((o) => o.kind === 'cand')
    expect(cands).toHaveLength(2)
    expect(cands[0]).toMatchObject({ label: 1, family: 'vcs', format: 'github_pat', rule: 1, s1: 2, pfx: 'ghp_' })
    expect(cands[1]).toMatchObject({ label: 0, family: null, format: null, rule: 0 })
    // The high-entropy token is reported by stage-1's entropy path (medium).
    expect(cands[1].s1).toBe(1)
    expect(cands[0].x).toHaveLength(FEATURE_COUNT)
    expect(cands[0].tok).toBeUndefined()
    expect(out.filter((o) => o.kind === 'miss')).toEqual([
      { kind: 'miss', id: 'r1', start: missStart, end: missStart + 2, family: 'generic', format: 'password', rule: 0, s1: -1 },
    ])
  })

  it('emits the candidate text only with --tokens', () => {
    const cands = processRecord(record, { tokens: true })
      .map((l) => JSON.parse(l))
      .filter((o) => o.kind === 'cand')
    expect(cands.map((c) => c.tok)).toEqual([FAKE_GITHUB_PAT, FAKE_HIGH_ENTROPY_TOKEN])
  })

  it('keeps only negatives or only positives (+ misses) on request', () => {
    const neg = processRecord(record, { keep: 'negatives' }).map((l) => JSON.parse(l))
    expect(neg.map((o) => [o.kind, o.label])).toEqual([['cand', 0]])
    const pos = processRecord(record, { keep: 'positives' }).map((l) => JSON.parse(l))
    expect(pos.map((o) => [o.kind, o.label ?? null])).toEqual([
      ['cand', 1],
      ['miss', null],
    ])
  })

  it('parses flags and rejects unknown or conflicting ones', () => {
    expect(parseArgs(['files', '--tokens', '--negatives-only'])).toEqual({
      mode: 'files',
      opts: { tokens: true, keep: 'negatives' },
    })
    expect(parseArgs(['schema'])).toEqual({ mode: 'schema', opts: { tokens: false, keep: 'all' } })
    expect(() => parseArgs(['files', '--bogus'])).toThrow(/unknown flag/)
    expect(() => parseArgs(['files', '--negatives-only', '--positives-only'])).toThrow(/mutually exclusive/)
  })

  it('ruleSpans finds vendor rule matches', () => {
    expect(ruleSpans(`x=${FAKE_GITHUB_PAT}`)).toEqual([[2, 2 + FAKE_GITHUB_PAT.length]])
    // The model decides about these, so they are training data and not a certain finding.
    expect(ruleSpans(`redis://app:${FAKE_HIGH_ENTROPY_TOKEN}@cache`)).toEqual([])
  })
})

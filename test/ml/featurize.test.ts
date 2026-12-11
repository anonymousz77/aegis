import { describe, expect, it } from 'vitest'
import { processRecord, ruleSpans } from '../../src/ml/featurize'
import { FAKE_GITHUB_PAT, FAKE_HIGH_ENTROPY_TOKEN } from '../helpers/fakeSecrets'
import { FEATURE_COUNT } from '../../src/core/secrets/features'

describe('featurize service', () => {
  it('labels candidates overlapping a positive, flags rule overlap, reports misses', () => {
    const text = `t = "${FAKE_GITHUB_PAT}"\nh = "${FAKE_HIGH_ENTROPY_TOKEN}"\nshort = "ab"`
    const start = text.indexOf(FAKE_GITHUB_PAT)
    const missStart = text.indexOf('"ab"') + 1
    const out = processRecord({
      id: 'r1',
      path: '/repo/a.py',
      text,
      positives: [
        { start, end: start + FAKE_GITHUB_PAT.length, family: 'vcs' },
        { start: missStart, end: missStart + 2, family: 'generic' },
      ],
    }).map((l) => JSON.parse(l))
    const cands = out.filter((o) => o.kind === 'cand')
    expect(cands).toHaveLength(2)
    expect(cands[0]).toMatchObject({ label: 1, family: 'vcs', rule: 1 })
    expect(cands[1]).toMatchObject({ label: 0, family: null, rule: 0 })
    expect(cands[0].x).toHaveLength(FEATURE_COUNT)
    expect(out.filter((o) => o.kind === 'miss')).toEqual([{ kind: 'miss', id: 'r1', start: missStart, end: missStart + 2, family: 'generic' }])
  })

  it('ruleSpans finds vendor rule matches', () => {
    expect(ruleSpans(`x=${FAKE_GITHUB_PAT}`)).toEqual([[2, 2 + FAKE_GITHUB_PAT.length]])
  })
})

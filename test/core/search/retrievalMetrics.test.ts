import { describe, expect, it } from 'vitest'
import { covers, rankingScore, rankOf } from '../../../src/core/search/retrievalMetrics'

const at = (file: string, startLine: number, endLine: number): { file: string; startLine: number; endLine: number } => ({
  file,
  startLine,
  endLine,
})

describe('retrieval metrics', () => {
  it('counts a hit only when it shares half of the shorter range', () => {
    expect(covers(at('a', 1, 10), at('a', 1, 10))).toBe(true)
    expect(covers(at('a', 1, 60), at('a', 20, 24))).toBe(true) // answer inside a larger chunk
    expect(covers(at('a', 1, 10), at('a', 10, 19))).toBe(false) // one shared line of ten
    expect(covers(at('a', 1, 10), at('a', 6, 15))).toBe(true) // five of ten
    expect(covers(at('b', 1, 10), at('a', 1, 10))).toBe(false)
    expect(covers(at('a', 1, 10), at('a', 30, 40))).toBe(false)
    expect(covers(at('a', 5, 5), at('a', 5, 5))).toBe(true)
  })

  it('finds the first covering hit', () => {
    expect(rankOf([at('b', 1, 2), at('a', 1, 3), at('a', 1, 3)], at('a', 1, 3))).toBe(2)
    expect(rankOf([at('b', 1, 2)], at('a', 1, 3))).toBeNull()
  })

  it('scores ranks like the definitions say', () => {
    const s = rankingScore([1, 2, null, 11], 10)
    expect(s.queries).toBe(4)
    expect(s.mrr).toBeCloseTo((1 + 1 / 2) / 4)
    expect(s.ndcg).toBeCloseTo((1 + 1 / Math.log2(3)) / 4)
    expect(s.recall).toBe(0.5)
    expect(s.top1).toBe(0.25)
    expect(rankingScore([]).mrr).toBe(0)
  })
})

/** Ranking metrics for questions with exactly one right answer. */
export interface LineRange {
  file: string
  startLine: number
  endLine: number
}

/** True when the two ranges share at least half of the shorter one. */
export function covers(hit: LineRange, answer: LineRange): boolean {
  if (hit.file !== answer.file) return false
  const shared = Math.min(hit.endLine, answer.endLine) - Math.max(hit.startLine, answer.startLine) + 1
  return shared * 2 >= Math.min(hit.endLine - hit.startLine, answer.endLine - answer.startLine) + 1
}

/** 1-based rank of the first hit that covers the answer, or null. */
export function rankOf(hits: readonly LineRange[], answer: LineRange): number | null {
  const i = hits.findIndex((h) => covers(h, answer))
  return i < 0 ? null : i + 1
}

export interface RankingScore {
  queries: number
  mrr: number
  ndcg: number
  recall: number
  top1: number
}

/** MRR, nDCG and recall at `cutoff` from the rank of each question's answer. */
export function rankingScore(ranks: readonly (number | null)[], cutoff = 10): RankingScore {
  const n = Math.max(1, ranks.length)
  const within = ranks.filter((r): r is number => r !== null && r <= cutoff)
  const sum = (f: (r: number) => number): number => within.reduce((s, r) => s + f(r), 0) / n
  return {
    queries: ranks.length,
    mrr: sum((r) => 1 / r),
    // One relevant result: the ideal gain is 1, so nDCG is the discount at its rank.
    ndcg: sum((r) => 1 / Math.log2(r + 1)),
    recall: within.length / n,
    top1: within.filter((r) => r === 1).length / n,
  }
}

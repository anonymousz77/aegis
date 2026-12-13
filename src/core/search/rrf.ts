export interface Scored {
  id: number
  score: number
}

/**
 * Reciprocal Rank Fusion (Cormack et al., 2009): score(d) = Σ w / (k + rank).
 * Ties keep first-seen order. `weights[i]` belongs to `rankings[i]`; all 1 when omitted.
 */
export function reciprocalRankFusion(rankings: ReadonlyArray<readonly number[]>, k = 60, weights: readonly number[] = []): Scored[] {
  const scores = new Map<number, number>()
  rankings.forEach((ranking, r) => {
    const w = weights[r] ?? 1
    ranking.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + w / (k + i + 1)))
  })
  return [...scores].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score)
}

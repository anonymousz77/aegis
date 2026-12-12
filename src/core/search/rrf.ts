export interface Scored {
  id: number
  score: number
}

/** Reciprocal Rank Fusion (Cormack et al., 2009): score(d) = Σ 1 / (k + rank). Ties keep first-seen order. */
export function reciprocalRankFusion(rankings: ReadonlyArray<readonly number[]>, k = 60): Scored[] {
  const scores = new Map<number, number>()
  for (const ranking of rankings) {
    ranking.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1)))
  }
  return [...scores].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score)
}

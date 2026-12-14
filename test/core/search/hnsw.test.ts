import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { Hnsw } from '../../../src/core/search/hnsw'
import { reciprocalRankFusion } from '../../../src/core/search/rrf'

function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Clustered unit vectors: closer to real embeddings than uniform noise, and harder than it looks. */
function vectors(n: number, dim: number, seed: number): Float32Array[] {
  const centreRng = rng(99)
  const r = rng(seed)
  const gauss = (g: () => number): number => Math.sqrt(-2 * Math.log(1 - g())) * Math.cos(2 * Math.PI * g())
  const centres = Array.from({ length: 50 }, () => Float32Array.from({ length: dim }, () => gauss(centreRng)))
  return Array.from({ length: n }, () => {
    const c = centres[Math.floor(r() * centres.length)]
    const v = Float32Array.from(c, (x) => x + 0.8 * gauss(r))
    const norm = Math.hypot(...v)
    return v.map((x) => x / norm)
  })
}

const dot = (a: Float32Array, b: Float32Array): number => a.reduce((s, x, i) => s + x * b[i], 0)
const exact = (data: Float32Array[], q: Float32Array, k: number, skip = new Set<number>()): number[] =>
  data
    .map((v, i) => [i, skip.has(i) ? -2 : dot(v, q)] as const)
    .sort((a, b) => b[1] - a[1])
    .slice(0, k)
    .map(([i]) => i)

describe('Hnsw', () => {
  it('reaches recall@10 of at least 0.95 against exact search on 20,000 vectors (ADR-0005 gate)', () => {
    const dim = 64
    const data = vectors(20_000, dim, 1)
    const queries = vectors(100, dim, 2)
    const ix = new Hnsw(dim, { seed: 7 })
    data.forEach((v, i) => ix.add(i, v))
    let hit = 0
    for (const q of queries) {
      const truth = new Set(exact(data, q, 10))
      expect(new Set(ix.exact(q, 10).map((r) => r.id))).toEqual(truth)
      hit += ix.search(q, 10).filter((r) => truth.has(r.id)).length
    }
    expect(hit / (queries.length * 10)).toBeGreaterThanOrEqual(0.95)
  }, 180_000)

  it('returns similarities in descending order and finds an indexed vector itself', () => {
    const data = vectors(500, 32, 3)
    const ix = new Hnsw(32, { seed: 1 })
    data.forEach((v, i) => ix.add(1000 + i, v))
    const r = ix.search(data[42], 5)
    expect(r[0].id).toBe(1042)
    expect(r[0].score).toBeCloseTo(1, 5)
    expect(r.map((x) => x.score)).toEqual([...r.map((x) => x.score)].sort((a, b) => b - a))
  })

  it('never returns deleted vectors, keeps recall, and compacts', () => {
    const data = vectors(2000, 32, 4)
    const ix = new Hnsw(32, { seed: 1 })
    data.forEach((v, i) => ix.add(i, v))
    const gone = new Set<number>()
    for (let i = 0; i < 2000; i += 3) {
      ix.remove(i)
      gone.add(i)
    }
    expect(ix.size).toBe(2000 - gone.size)
    expect(ix.deletedRatio).toBeGreaterThan(0.2)
    const check = (index: Hnsw): number => {
      let hit = 0
      for (const q of vectors(50, 32, 5)) {
        const got = index.search(q, 10)
        expect(got.some((g) => gone.has(g.id))).toBe(false)
        const truth = new Set(exact(data, q, 10, gone))
        hit += got.filter((g) => truth.has(g.id)).length
      }
      return hit / 500
    }
    expect(check(ix)).toBeGreaterThanOrEqual(0.9)
    const steps = ix.compaction()
    let step = steps.next()
    while (!step.done) step = steps.next()
    const compact = step.value
    expect(compact.deletedRatio).toBe(0)
    expect(check(compact)).toBeGreaterThanOrEqual(0.9)
  }, 60_000)

  it('survives a serialisation round trip and rejects damaged data', () => {
    const data = vectors(300, 16, 6)
    const ix = new Hnsw(16, { seed: 1 })
    data.forEach((v, i) => ix.add(i * 2, v))
    ix.remove(10)
    const bytes = ix.serialize()
    const copy = Hnsw.deserialize(bytes)
    for (const q of data.slice(0, 20)) expect(copy.search(q, 5)).toEqual(ix.search(q, 5))
    copy.add(9999, data[0])
    expect(copy.search(data[0], 2).map((r) => r.id)).toContain(9999)
    expect(() => Hnsw.deserialize(bytes.slice(0, bytes.length - 8))).toThrow(/corrupt/)
    const bad = bytes.slice()
    bad[0] ^= 0xff
    expect(() => Hnsw.deserialize(bad)).toThrow(/corrupt/)
  })

  it('works when empty, with one vector, and with duplicates', () => {
    const ix = new Hnsw(4, { seed: 1 })
    const v = Float32Array.from([1, 0, 0, 0])
    expect(ix.search(v, 3)).toEqual([])
    for (let i = 0; i < 100; i++) ix.add(i, v)
    expect(ix.search(v, 10)).toHaveLength(10)
    expect(() => ix.add(5, v)).toThrow(/already/)
    expect(() => ix.add(500, Float32Array.from([1, 0]))).toThrow(/dimension/)
  })

  it('property: results are distinct, live ids', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 60 }), fc.integer({ min: 1, max: 20 }), fc.nat(1000), (n, k, seed) => {
        const data = vectors(n, 8, seed)
        const ix = new Hnsw(8, { seed })
        data.forEach((v, i) => ix.add(i, v))
        for (let i = 0; i < n; i += 4) ix.remove(i)
        const got = ix.search(data[0], k).map((r) => r.id)
        expect(new Set(got).size).toBe(got.length)
        expect(got.every((id) => id < n && id % 4 !== 0)).toBe(true)
      }),
      { numRuns: 60 }
    )
  })
})

describe('reciprocalRankFusion', () => {
  it('rewards agreement between rankings (k = 60)', () => {
    const fused = reciprocalRankFusion([
      [1, 2, 3],
      [3, 4, 1],
    ])
    expect(fused.map((r) => r.id)).toEqual([1, 3, 2, 4])
    expect(fused[0].score).toBeCloseTo(1 / 61 + 1 / 63, 10)
  })
})

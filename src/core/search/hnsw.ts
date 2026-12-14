/**
 * Hierarchical Navigable Small World graph (Malkov & Yashunin, 2016) in plain
 * TypeScript (ADR-0005). Vectors must be L2-normalised; similarity is their dot
 * product. Deletions leave a tombstone that is still walked through but never
 * returned; run `compaction()` once `deletedRatio` is high.
 */
import type { Scored } from './rrf'

export interface HnswOptions {
  /** Links per node on the upper layers; the bottom layer holds twice as many. */
  M?: number
  efConstruction?: number
  efSearch?: number
  seed?: number
}

const MAGIC = 0x57534e48 // "HNSW"
const FORMAT = 1
const HEADER_WORDS = 12

interface Hit {
  id: number
  sim: number
}

/** Binary heap over node indices keyed by similarity. `sign` 1: best first; -1: worst first. */
class Heap {
  private readonly ids: number[] = []
  private readonly keys: number[] = []
  constructor(private readonly sign: 1 | -1) {}

  get size(): number {
    return this.ids.length
  }
  get topSim(): number {
    return this.keys[0] * this.sign
  }

  push(id: number, sim: number): void {
    const key = sim * this.sign
    let i = this.ids.length
    this.ids.push(id)
    this.keys.push(key)
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.keys[p] >= key) break
      this.ids[i] = this.ids[p]
      this.keys[i] = this.keys[p]
      i = p
    }
    this.ids[i] = id
    this.keys[i] = key
  }

  pop(): Hit {
    const id = this.ids[0]
    const sim = this.keys[0] * this.sign
    const lastId = this.ids.pop() as number
    const lastKey = this.keys.pop() as number
    const n = this.ids.length
    if (n > 0) {
      let i = 0
      for (;;) {
        let c = 2 * i + 1
        if (c >= n) break
        if (c + 1 < n && this.keys[c + 1] > this.keys[c]) c++
        if (this.keys[c] <= lastKey) break
        this.ids[i] = this.ids[c]
        this.keys[i] = this.keys[c]
        i = c
      }
      this.ids[i] = lastId
      this.keys[i] = lastKey
    }
    return { id, sim }
  }
}

type Enlargeable = Float32Array | Float64Array | Uint8Array | Int32Array | Uint32Array

function enlarge<T extends Enlargeable>(a: T, size: number): T {
  const b = new (a.constructor as new (n: number) => T)(size)
  b.set(a as never)
  return b
}

/** Share of the links a full node keeps when one more arrives. */
const TRIM_TO = 0.75

export class Hnsw {
  readonly M: number
  private readonly M0: number
  private readonly efConstruction: number
  private readonly efSearch: number
  private readonly levelFactor: number
  private rngState: number

  private count = 0
  private capacity = 0
  private vectors = new Float32Array(0)
  private externalIds = new Float64Array(0)
  private levels = new Uint8Array(0)
  private deleted = new Uint8Array(0)
  /** Bottom layer: per node, the link count followed by up to M0 links. */
  private links0 = new Int32Array(0)
  /** Upper layers: `upper[node][level - 1]` = links. */
  private upper: number[][][] = []
  private entry = -1
  private maxLevel = -1
  private readonly byId = new Map<number, number>()
  private visited = new Uint32Array(0)
  private epoch = 0

  constructor(
    readonly dim: number,
    private readonly options: HnswOptions = {}
  ) {
    this.M = options.M ?? 16
    this.M0 = this.M * 2
    this.efConstruction = options.efConstruction ?? 120
    this.efSearch = options.efSearch ?? 64
    this.levelFactor = 1 / Math.log(this.M)
    this.rngState = (options.seed ?? 0x9e3779b9) >>> 0
  }

  /** Live (not deleted) vectors. */
  get size(): number {
    return this.byId.size
  }
  get deletedRatio(): number {
    return this.count === 0 ? 0 : 1 - this.byId.size / this.count
  }
  has(id: number): boolean {
    return this.byId.has(id)
  }

  add(id: number, vector: Float32Array): void {
    if (vector.length !== this.dim) throw new Error(`vector has dimension ${vector.length}, the index ${this.dim}`)
    if (this.byId.has(id)) throw new Error(`vector ${id} is already indexed`)
    if (this.count === this.capacity) this.grow()
    const node = this.count++
    this.vectors.set(vector, node * this.dim)
    this.externalIds[node] = id
    this.byId.set(id, node)
    const level = Math.min(31, Math.floor(-Math.log(1 - this.random()) * this.levelFactor))
    this.levels[node] = level
    this.upper[node] = Array.from({ length: level }, () => [])

    if (this.entry === -1) {
      this.entry = node
      this.maxLevel = level
      return
    }
    let current = this.entry
    for (let l = this.maxLevel; l > level; l--) current = this.greedy(vector, current, l)
    for (let l = Math.min(level, this.maxLevel); l >= 0; l--) {
      const found = this.searchLayer(vector, current, this.efConstruction, l)
      const chosen = this.selectNeighbours(found, this.M)
      this.setLinks(node, l, chosen)
      for (const n of chosen) this.connect(n, node, l)
      current = found[0].id
    }
    if (level > this.maxLevel) {
      this.maxLevel = level
      this.entry = node
    }
  }

  remove(id: number): boolean {
    const node = this.byId.get(id)
    if (node === undefined) return false
    this.deleted[node] = 1
    this.byId.delete(id)
    return true
  }

  search(query: Float32Array, k: number, ef = this.efSearch): Scored[] {
    if (query.length !== this.dim) throw new Error(`query has dimension ${query.length}, the index ${this.dim}`)
    if (this.entry === -1 || this.byId.size === 0) return []
    let current = this.entry
    for (let l = this.maxLevel; l > 0; l--) current = this.greedy(query, current, l)
    // Tombstones take up room in the candidate list, so widen it by their share.
    const width = Math.ceil(Math.max(ef, k) / Math.max(0.1, 1 - this.deletedRatio))
    return this.searchLayer(query, current, width, 0)
      .filter((c) => this.deleted[c.id] === 0)
      .slice(0, k)
      .map((c) => ({ id: this.externalIds[c.id], score: c.sim }))
  }

  /** The true answer, by comparing with every vector: the yardstick for `search`. */
  exact(query: Float32Array, k: number): Scored[] {
    const best: Scored[] = []
    for (let n = 0; n < this.count; n++) {
      if (this.deleted[n] !== 0) continue
      const score = this.similarity(query, n)
      if (best.length === k && score <= best[k - 1].score) continue
      let at = best.length
      while (at > 0 && best[at - 1].score < score) at--
      best.splice(at, 0, { id: this.externalIds[n], score })
      if (best.length > k) best.pop()
    }
    return best
  }

  /**
   * Builds a fresh index that holds only the live vectors, one per step. That takes
   * as long as the first build, so the caller pauses between steps. This index can
   * be searched meanwhile but must not change.
   */
  *compaction(): Generator<void, Hnsw> {
    const out = new Hnsw(this.dim, this.options)
    for (let n = 0; n < this.count; n++) {
      if (this.deleted[n] !== 0) continue
      out.add(this.externalIds[n], this.vectorOf(n))
      yield
    }
    return out
  }

  // --------------------------------------------------------------------------- graph

  private random(): number {
    this.rngState = (this.rngState + 0x6d2b79f5) >>> 0
    let t = Math.imul(this.rngState ^ (this.rngState >>> 15), 1 | this.rngState)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  private grow(): void {
    const cap = Math.max(64, Math.ceil(this.capacity * 1.6))
    this.vectors = enlarge(this.vectors, cap * this.dim)
    this.externalIds = enlarge(this.externalIds, cap)
    this.levels = enlarge(this.levels, cap)
    this.deleted = enlarge(this.deleted, cap)
    this.links0 = enlarge(this.links0, cap * (this.M0 + 1))
    this.visited = enlarge(this.visited, cap)
    this.capacity = cap
  }

  private similarity(query: Float32Array, node: number): number {
    const v = this.vectors
    const d = this.dim
    let at = node * d
    let s = 0
    let i = 0
    for (; i + 3 < d; i += 4, at += 4) {
      s += query[i] * v[at] + query[i + 1] * v[at + 1] + query[i + 2] * v[at + 2] + query[i + 3] * v[at + 3]
    }
    for (; i < d; i++, at++) s += query[i] * v[at]
    return s
  }

  private vectorOf(node: number): Float32Array {
    return this.vectors.subarray(node * this.dim, (node + 1) * this.dim)
  }

  private forEachLink(node: number, level: number, f: (n: number) => void): void {
    if (level === 0) {
      const base = node * (this.M0 + 1)
      const n = this.links0[base]
      for (let i = 1; i <= n; i++) f(this.links0[base + i])
    } else {
      for (const n of this.upper[node][level - 1]) f(n)
    }
  }

  private setLinks(node: number, level: number, links: readonly number[]): void {
    if (level === 0) {
      const base = node * (this.M0 + 1)
      this.links0[base] = links.length
      for (let i = 0; i < links.length; i++) this.links0[base + 1 + i] = links[i]
    } else {
      this.upper[node][level - 1] = [...links]
    }
  }

  private greedy(query: Float32Array, from: number, level: number): number {
    let best = from
    let sim = this.similarity(query, from)
    for (let moved = true; moved; ) {
      moved = false
      this.forEachLink(best, level, (n) => {
        const s = this.similarity(query, n)
        if (s > sim) {
          sim = s
          best = n
          moved = true
        }
      })
    }
    return best
  }

  /** The best `ef` nodes of one layer, most similar first. */
  private searchLayer(query: Float32Array, from: number, ef: number, level: number): Hit[] {
    if (++this.epoch === 0xffffffff) {
      this.visited.fill(0)
      this.epoch = 1
    }
    const open = new Heap(1)
    const best = new Heap(-1)
    const sim0 = this.similarity(query, from)
    open.push(from, sim0)
    best.push(from, sim0)
    this.visited[from] = this.epoch
    while (open.size > 0) {
      if (best.size >= ef && open.topSim < best.topSim) break
      const { id } = open.pop()
      this.forEachLink(id, level, (n) => {
        if (this.visited[n] === this.epoch) return
        this.visited[n] = this.epoch
        const s = this.similarity(query, n)
        if (best.size < ef || s > best.topSim) {
          open.push(n, s)
          best.push(n, s)
          if (best.size > ef) best.pop()
        }
      })
    }
    const out = new Array<Hit>(best.size)
    for (let i = best.size - 1; i >= 0; i--) out[i] = best.pop()
    return out
  }

  /**
   * Heuristic neighbour selection (algorithm 4): skip a candidate that is closer
   * to an already chosen neighbour than to the new node, which keeps links
   * between clusters; fill up with the nearest skipped ones.
   */
  private selectNeighbours(candidates: readonly Hit[], m: number): number[] {
    const chosen: number[] = []
    const skipped: number[] = []
    for (const c of candidates) {
      if (chosen.length === m) break
      const v = this.vectorOf(c.id)
      if (chosen.some((n) => this.similarity(v, n) > c.sim)) skipped.push(c.id)
      else chosen.push(c.id)
    }
    for (const s of skipped) {
      if (chosen.length === m) break
      chosen.push(s)
    }
    return chosen
  }

  private connect(node: number, to: number, level: number): void {
    const max = level === 0 ? this.M0 : this.M
    const links: number[] = []
    this.forEachLink(node, level, (n) => links.push(n))
    links.push(to)
    // Trimming costs several hundred comparisons, so it makes room for the next few links at once.
    if (links.length <= max) {
      this.setLinks(node, level, links)
      return
    }
    const v = this.vectorOf(node)
    const ranked = links.map((id) => ({ id, sim: this.similarity(v, id) })).sort((a, b) => b.sim - a.sim)
    this.setLinks(node, level, this.selectNeighbours(ranked, Math.ceil(max * TRIM_TO)))
  }

  // --------------------------------------------------------------------------- persistence

  /** Little-endian binary: header, ids, vectors, bottom links, upper links, levels, tombstones. */
  serialize(): Uint8Array {
    const n = this.count
    const upper: number[] = []
    for (let i = 0; i < n; i++) for (const links of this.upper[i]) upper.push(links.length, ...links)
    const bytes = Hnsw.byteLength(n, this.dim, this.M0, upper.length)
    const out = new Uint8Array(bytes)
    new Uint32Array(out.buffer, 0, HEADER_WORDS).set([
      MAGIC,
      FORMAT,
      this.dim,
      this.M,
      this.efConstruction,
      this.efSearch,
      n,
      this.entry + 1,
      this.maxLevel + 1,
      upper.length,
      this.rngState,
      bytes,
    ])
    let at = HEADER_WORDS * 4
    new Float64Array(out.buffer, at, n).set(this.externalIds.subarray(0, n))
    at += n * 8
    new Float32Array(out.buffer, at, n * this.dim).set(this.vectors.subarray(0, n * this.dim))
    at += n * this.dim * 4
    new Int32Array(out.buffer, at, n * (this.M0 + 1)).set(this.links0.subarray(0, n * (this.M0 + 1)))
    at += n * (this.M0 + 1) * 4
    new Int32Array(out.buffer, at, upper.length).set(upper)
    at += upper.length * 4
    out.set(this.levels.subarray(0, n), at)
    out.set(this.deleted.subarray(0, n), at + n)
    return out
  }

  private static byteLength(n: number, dim: number, M0: number, upper: number): number {
    return HEADER_WORDS * 4 + n * 8 + (n * dim + n * (M0 + 1) + upper) * 4 + 2 * n
  }

  /** Every count and link is checked, so a damaged or foreign file can neither crash the search nor read out of bounds. */
  static deserialize(bytes: Uint8Array): Hnsw {
    const fail = (why: string): never => {
      throw new Error(`corrupt vector index: ${why}`)
    }
    if (bytes.length < HEADER_WORDS * 4) fail('too short')
    const copy = new Uint8Array(bytes) // own buffer, aligned at offset 0
    const head = new Uint32Array(copy.buffer, 0, HEADER_WORDS)
    const [magic, format, dim, M, efConstruction, efSearch, n, entry, maxLevel, upperLength, rngState, length] = head
    if (magic !== MAGIC) fail('bad signature')
    if (format !== FORMAT) fail(`format ${format}`)
    const ix = new Hnsw(dim, { M, efConstruction, efSearch })
    if (length !== copy.length || Hnsw.byteLength(n, dim, ix.M0, upperLength) !== copy.length) fail('wrong length')
    if (entry > n || (n > 0 && entry === 0)) fail('entry point')
    let at = HEADER_WORDS * 4
    ix.externalIds = new Float64Array(copy.buffer.slice(at, at + n * 8))
    at += n * 8
    ix.vectors = new Float32Array(copy.buffer.slice(at, at + n * dim * 4))
    at += n * dim * 4
    ix.links0 = new Int32Array(copy.buffer.slice(at, at + n * (ix.M0 + 1) * 4))
    at += n * (ix.M0 + 1) * 4
    const upper = new Int32Array(copy.buffer, at, upperLength)
    at += upperLength * 4
    ix.levels = copy.slice(at, at + n)
    ix.deleted = copy.slice(at + n, at + 2 * n)
    const valid = (x: number): boolean => x >= 0 && x < n
    let u = 0
    for (let i = 0; i < n; i++) {
      const base = i * (ix.M0 + 1)
      if (ix.links0[base] < 0 || ix.links0[base] > ix.M0) fail('link count')
      for (let j = 1; j <= ix.links0[base]; j++) if (!valid(ix.links0[base + j])) fail('link target')
      const layers: number[][] = []
      for (let l = 0; l < ix.levels[i]; l++) {
        const c = upper[u++]
        if (!(c >= 0 && u + c <= upperLength)) fail('upper link count')
        const links = Array.from(upper.subarray(u, u + c))
        if (!links.every((x) => valid(x) && ix.levels[x] > l)) fail('upper link target')
        layers.push(links)
        u += c
      }
      ix.upper[i] = layers
      if (ix.deleted[i] === 0) ix.byId.set(ix.externalIds[i], i)
    }
    if (u !== upperLength) fail('upper links')
    if (n > 0 && ix.levels[entry - 1] !== maxLevel - 1) fail('top layer')
    ix.count = n
    ix.capacity = n
    ix.visited = new Uint32Array(n)
    ix.entry = entry - 1
    ix.maxLevel = maxLevel - 1
    ix.rngState = rngState
    return ix
  }
}

/**
 * The searchable state of one workspace: which chunks each file has, a vector
 * index and a keyword index over them, and hybrid queries (ADR-0005, ADR-0006).
 * Persisted as generation-numbered files plus a manifest that is renamed into
 * place last, so a crash leaves the old index or the new one, never a mix.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Bm25Index } from '../core/search/bm25'
import type { Chunk } from '../core/search/chunk'
import { Hnsw } from '../core/search/hnsw'
import { reciprocalRankFusion } from '../core/search/rrf'
import { writeFileAtomic } from '../runtime/fsutil'

/** Bump when the chunker, the document text, the tokens or a file format changes. */
export const INDEX_VERSION = 3
const MANIFEST = 'manifest.json'
const CANDIDATES = 50
/**
 * How the two rankings are merged, chosen on the validation questions of the
 * CodeSearchNet evaluation (ADR-0006). A small constant trusts the top of each
 * list; words weigh a little more than meaning.
 */
export const FUSION = { k: 5, weights: [0.85, 1] } as const
/**
 * Chunks less similar to the question than this are not results. On validation
 * the best hit lies above it for more than 99 % of the questions, and below it
 * for most questions that have nothing to do with the code.
 */
export const MIN_SIMILARITY = 0.3
const COMPACT_ABOVE = 0.2

export type SearchMode = 'hybrid' | 'vector' | 'keyword'

export interface ChunkRef {
  file: string
  startLine: number
  endLine: number
  symbol: string | null
  kind: Chunk['kind']
}

export interface SearchHit extends ChunkRef {
  score: number
  /** Cosine similarity, when the vector search returned this chunk. */
  similarity?: number
}

export interface FileRecord {
  hash: string
  size: number
  mtimeMs: number
  chunks: number[]
}

type Row = [id: number, start: number, end: number, symbol: string | null, kind: Chunk['kind']]

interface Manifest {
  version: number
  model: string
  dim: number
  generation: number
  nextId: number
  files: Record<string, [hash: string, size: number, mtimeMs: number, rows: Row[]]>
}

export class SearchIndex {
  private vectors: Hnsw
  private keywords: Bm25Index
  private readonly chunks = new Map<number, ChunkRef>()
  private readonly files = new Map<string, FileRecord>()
  private nextId = 1
  private generation = 0
  private dirty = false

  private constructor(
    private readonly dir: string,
    private readonly model: string,
    readonly dim: number,
    vectors?: Hnsw,
    keywords?: Bm25Index
  ) {
    this.vectors = vectors ?? new Hnsw(dim)
    this.keywords = keywords ?? new Bm25Index()
  }

  get fileCount(): number {
    return this.files.size
  }
  get chunkCount(): number {
    return this.chunks.size
  }
  get needsSave(): boolean {
    return this.dirty
  }
  file(rel: string): FileRecord | undefined {
    return this.files.get(rel)
  }
  filePaths(): string[] {
    return [...this.files.keys()]
  }

  /** Same content, new timestamp: nothing to re-index. */
  touch(rel: string, mtimeMs: number): void {
    const f = this.files.get(rel)
    if (f && f.mtimeMs !== mtimeMs) {
      f.mtimeMs = mtimeMs
      this.dirty = true
    }
  }

  /** Replaces everything known about a file. `documents[i]` is the indexed text of `chunks[i]`. */
  setFile(
    rel: string,
    meta: Omit<FileRecord, 'chunks'>,
    chunks: readonly Chunk[],
    documents: readonly string[],
    vectors: readonly Float32Array[]
  ): void {
    this.removeFile(rel)
    const ids: number[] = []
    chunks.forEach((c, i) => {
      const id = this.nextId++
      this.vectors.add(id, vectors[i])
      this.keywords.add(id, documents[i])
      this.chunks.set(id, { file: rel, startLine: c.startLine, endLine: c.endLine, symbol: c.symbol, kind: c.kind })
      ids.push(id)
    })
    this.files.set(rel, { ...meta, chunks: ids })
    this.dirty = true
  }

  removeFile(rel: string): boolean {
    const f = this.files.get(rel)
    if (!f) return false
    for (const id of f.chunks) {
      this.vectors.remove(id)
      this.keywords.remove(id)
      this.chunks.delete(id)
    }
    this.files.delete(rel)
    this.dirty = true
    return true
  }

  /** Forgets every file. */
  clear(): void {
    this.vectors = new Hnsw(this.dim)
    this.keywords = new Bm25Index()
    this.chunks.clear()
    this.files.clear()
    this.dirty = true
  }

  /** True when removed chunks make up enough of the graph to slow queries down. */
  get wantsCompaction(): boolean {
    return this.vectors.deletedRatio > COMPACT_ABOVE
  }

  /**
   * Rebuilds the graph without the removed chunks. Minutes of work for a large index,
   * so it stops every `sliceMs` for `pause`, where queries get their turn; the index
   * must not be changed until it is done. Gives up when `signal` is aborted.
   */
  async compact(pause: () => Promise<void>, sliceMs = 20, signal?: AbortSignal): Promise<void> {
    const steps = this.vectors.compaction()
    for (let started = performance.now(); ; ) {
      const step = steps.next()
      if (step.done) {
        this.vectors = step.value
        this.dirty = true
        return
      }
      if (performance.now() - started < sliceMs) continue
      await pause()
      if (signal?.aborted) return
      started = performance.now()
    }
  }

  search(query: string, vector: Float32Array | null, limit: number, mode: SearchMode = 'hybrid'): SearchHit[] {
    const near =
      mode === 'keyword' || !vector ? [] : this.vectors.search(vector, Math.max(CANDIDATES, limit)).filter((r) => r.score >= MIN_SIMILARITY)
    const words = mode === 'vector' ? [] : this.keywords.search(query, Math.max(CANDIDATES, limit))
    const similarity = new Map(near.map((r) => [r.id, r.score]))
    const ranked =
      mode === 'hybrid'
        ? reciprocalRankFusion([near.map((r) => r.id), words.map((r) => r.id)], FUSION.k, FUSION.weights)
        : mode === 'vector'
          ? near
          : words
    return ranked.slice(0, limit).map((r) => {
      const hit: SearchHit = { ...(this.chunks.get(r.id) as ChunkRef), score: r.score }
      const s = similarity.get(r.id)
      if (s !== undefined) hit.similarity = s
      return hit
    })
  }

  /** The nearest chunks by comparing with all of them, for the benchmark. */
  exactVectors(question: Float32Array, k: number): number {
    return this.vectors.exact(question, k).length
  }

  /** Share of the truly nearest chunks that the graph finds, for the evaluation. */
  vectorRecall(questions: readonly Float32Array[], k: number): number {
    let found = 0
    for (const q of questions) {
      const truth = new Set(this.vectors.exact(q, k).map((r) => r.id))
      found += this.vectors.search(q, Math.max(CANDIDATES, k)).slice(0, k).filter((r) => truth.has(r.id)).length
    }
    return found / (questions.length * k)
  }

  // --------------------------------------------------------------------------- persistence

  private static names(generation: number): { vectors: string; keywords: string } {
    return { vectors: `vectors-${generation}.bin`, keywords: `keywords-${generation}.bin` }
  }

  save(): void {
    if (!this.dirty && this.generation > 0) return
    const generation = this.generation + 1
    const names = SearchIndex.names(generation)
    fs.mkdirSync(this.dir, { recursive: true })
    writeFileAtomic(path.join(this.dir, names.vectors), this.vectors.serialize(), 0o600)
    writeFileAtomic(path.join(this.dir, names.keywords), this.keywords.serialize(), 0o600)
    const manifest: Manifest = {
      version: INDEX_VERSION,
      model: this.model,
      dim: this.dim,
      generation,
      nextId: this.nextId,
      files: Object.fromEntries(
        [...this.files].map(([rel, f]) => [
          rel,
          [
            f.hash,
            f.size,
            f.mtimeMs,
            f.chunks.map((id): Row => {
              const c = this.chunks.get(id) as ChunkRef
              return [id, c.startLine, c.endLine, c.symbol, c.kind]
            }),
          ],
        ])
      ),
    }
    writeFileAtomic(path.join(this.dir, MANIFEST), JSON.stringify(manifest), 0o600)
    this.generation = generation
    this.dirty = false
    const keep = new Set([MANIFEST, names.vectors, names.keywords])
    for (const name of fs.readdirSync(this.dir)) {
      if (!keep.has(name) && /^(vectors|keywords)-\d+\.bin$|\.tmp$/.test(name)) fs.rmSync(path.join(this.dir, name), { force: true })
    }
  }

  /**
   * Opens the stored index, or an empty one when there is none, it was built by
   * another version or model, or it is damaged (`reason` says which).
   */
  static open(dir: string, model: string, dim: number): { index: SearchIndex; reason: string | null } {
    const empty = (reason: string | null): { index: SearchIndex; reason: string | null } => ({
      index: new SearchIndex(dir, model, dim),
      reason,
    })
    const file = path.join(dir, MANIFEST)
    if (!fs.existsSync(file)) return empty(null)
    try {
      const m = JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest
      if (m.version !== INDEX_VERSION) return empty(`index format ${m.version} is not ${INDEX_VERSION}`)
      if (m.model !== model || m.dim !== dim) return empty(`it was built with ${m.model}`)
      const names = SearchIndex.names(m.generation)
      const vectors = Hnsw.deserialize(fs.readFileSync(path.join(dir, names.vectors)))
      const keywords = Bm25Index.deserialize(fs.readFileSync(path.join(dir, names.keywords)))
      if (vectors.dim !== dim) return empty(`its vectors have dimension ${vectors.dim}`)
      const index = new SearchIndex(dir, model, dim, vectors, keywords)
      for (const [rel, [hash, size, mtimeMs, rows]] of Object.entries(m.files)) {
        for (const [id, startLine, endLine, symbol, kind] of rows) {
          if (!vectors.has(id)) return empty(`chunk ${id} has no vector`)
          index.chunks.set(id, { file: rel, startLine, endLine, symbol, kind })
        }
        index.files.set(rel, { hash, size, mtimeMs, chunks: rows.map((r) => r[0]) })
      }
      if (index.chunks.size !== vectors.size || index.chunks.size !== keywords.size) return empty('its parts do not match')
      index.nextId = m.nextId
      index.generation = m.generation
      return { index, reason: null }
    } catch (err) {
      return empty((err as Error).message)
    }
  }
}

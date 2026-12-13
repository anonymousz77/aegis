import { codeTokens } from './tokens'
import type { Scored } from './rrf'

const K1 = 1.2
const B = 0.75
const FORMAT = 1

/** Document ids and term frequencies of one term, interleaved in a growable typed array (8 bytes per posting). */
interface Postings {
  data: Uint32Array
  n: number
}

/**
 * Okapi BM25 over code tokens. Removing a document only marks it; its postings
 * disappear when enough have piled up or the index is serialised.
 */
export class Bm25Index {
  private readonly terms = new Map<string, Postings>()
  private readonly lengths = new Map<number, number>()
  private totalLength = 0
  private readonly removed = new Set<number>()

  get size(): number {
    return this.lengths.size
  }

  add(id: number, text: string): void {
    if (this.lengths.has(id)) throw new Error(`document ${id} is already indexed`)
    if (this.removed.has(id)) this.purge()
    const tf = new Map<string, number>()
    const tokens = codeTokens(text)
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
    for (const [term, count] of tf) {
      let p = this.terms.get(term)
      if (!p) this.terms.set(term, (p = { data: new Uint32Array(2), n: 0 }))
      if (p.n * 2 === p.data.length) {
        const grown = new Uint32Array(p.data.length * 2)
        grown.set(p.data)
        p.data = grown
      }
      p.data[p.n * 2] = id
      p.data[p.n * 2 + 1] = count
      p.n++
    }
    this.lengths.set(id, tokens.length)
    this.totalLength += tokens.length
  }

  remove(id: number): void {
    const len = this.lengths.get(id)
    if (len === undefined) return
    this.lengths.delete(id)
    this.totalLength -= len
    this.removed.add(id)
    if (this.removed.size > 1000 && this.removed.size > this.lengths.size / 4) this.purge()
  }

  search(query: string, k: number): Scored[] {
    const n = this.lengths.size
    if (n === 0) return []
    const avg = this.totalLength / n || 1
    const scores = new Map<number, number>()
    for (const term of new Set(codeTokens(query))) {
      const p = this.terms.get(term)
      if (!p) continue
      let df = 0
      for (let i = 0; i < p.n; i++) if (this.lengths.has(p.data[i * 2])) df++
      if (df === 0) continue
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
      for (let i = 0; i < p.n; i++) {
        const id = p.data[i * 2]
        const len = this.lengths.get(id)
        if (len === undefined) continue
        const tf = p.data[i * 2 + 1]
        const s = (idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * len) / avg))
        scores.set(id, (scores.get(id) ?? 0) + s)
      }
    }
    return [...scores]
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score || a.id - b.id)
      .slice(0, k)
  }

  private purge(): void {
    for (const [term, p] of this.terms) {
      let w = 0
      for (let i = 0; i < p.n; i++) {
        if (this.removed.has(p.data[i * 2])) continue
        p.data[w * 2] = p.data[i * 2]
        p.data[w * 2 + 1] = p.data[i * 2 + 1]
        w++
      }
      p.n = w
      if (w === 0) this.terms.delete(term)
    }
    this.removed.clear()
  }

  /** JSON header (terms, posting counts, document lengths), then all postings. */
  serialize(): Uint8Array {
    this.purge()
    const terms = [...this.terms]
    const header = new TextEncoder().encode(
      JSON.stringify({ format: FORMAT, terms: terms.map(([t, p]) => [t, p.n]), docs: [...this.lengths] })
    )
    const pad = (4 - (header.length % 4)) % 4
    const total = terms.reduce((s, [, p]) => s + p.n * 2, 0)
    const out = new Uint8Array(4 + header.length + pad + total * 4)
    new DataView(out.buffer).setUint32(0, header.length, true)
    out.set(header, 4)
    const body = new Uint32Array(out.buffer, 4 + header.length + pad, total)
    let at = 0
    for (const [, p] of terms) {
      body.set(p.data.subarray(0, p.n * 2), at)
      at += p.n * 2
    }
    return out
  }

  static deserialize(bytes: Uint8Array): Bm25Index {
    const ix = new Bm25Index()
    const problem = ix.read(new Uint8Array(bytes)) // own buffer, aligned at offset 0
    if (problem !== null) throw new Error(`corrupt keyword index: ${problem}`)
    return ix
  }

  /** Fills an empty index from `serialize()` output; returns what is wrong with it, or null. */
  private read(copy: Uint8Array): string | null {
    try {
      const headerLength = new DataView(copy.buffer).getUint32(0, true)
      const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(copy.subarray(4, 4 + headerLength))) as {
        format: number
        terms: Array<[string, number]>
        docs: Array<[number, number]>
      }
      if (header.format !== FORMAT) return `format ${header.format}`
      const start = 4 + headerLength + ((4 - (headerLength % 4)) % 4)
      const body = new Uint32Array(copy.buffer, start, (copy.length - start) / 4)
      let at = 0
      for (const [term, n] of header.terms) {
        this.terms.set(term, { data: body.slice(at, at + n * 2), n })
        at += n * 2
      }
      if (at !== body.length) return 'length mismatch'
      for (const [id, len] of header.docs) {
        this.lengths.set(id, len)
        this.totalLength += len
      }
      return null
    } catch (err) {
      return (err as Error).message
    }
  }
}

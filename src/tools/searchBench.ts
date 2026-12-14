/**
 * Speed and memory of semantic search against the budgets in docs/DESIGN.md.
 *
 *   node out/tools/search-bench.cjs scale --chunks 100000 --out scale.json
 *   node out/tools/search-bench.cjs repo --root <checkout> --workers 4 --out repo.json
 *
 * `scale` fills an index with synthetic chunks (clustered vectors, Zipf-like
 * words), so it needs no model. `repo` indexes a real checkout with the real
 * model. CI runs both (.github/workflows/bench.yml); laptops throttle.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parseArgs } from 'node:util'
import { EMBEDDING_MODEL_ID, embeddingModelPaths } from '../net'
import { silenceOrt } from '../runtime/quietOrt'
import { Indexer } from '../search/indexer'
import { EMBEDDING_DIM } from '../search/model'
import { CodeParser } from '../search/parser'
import { EmbedPool } from '../search/pool'
import { SearchIndex } from '../search/searchIndex'

const round = (x: number, digits = 1): number => Number(x.toFixed(digits))
const megabytes = (bytes: number): number => round(bytes / 1e6)
const quantile = (xs: readonly number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]
}
const spread = (ms: readonly number[]): Record<string, number> => ({
  p50: round(quantile(ms, 0.5), 2),
  p95: round(quantile(ms, 0.95), 2),
  p99: round(quantile(ms, 0.99), 2),
})
const machine = (): Record<string, unknown> => ({ cpu: os.cpus()[0]?.model, threads: os.cpus().length, node: process.version, os: process.platform })
const settle = (): number => {
  ;(globalThis as { gc?: () => void }).gc?.()
  return process.memoryUsage().rss
}

/** Deterministic generator (mulberry32), so two runs index the same data. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function scale(chunks: number, dir: string): Record<string, unknown> {
  const rnd = random(7)
  const gauss = (): number => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd())
  const centres = Array.from({ length: 200 }, () => Float32Array.from({ length: EMBEDDING_DIM }, gauss))
  const vector = (): Float32Array => {
    const c = centres[Math.floor(rnd() * centres.length)]
    const v = c.map((x) => x + gauss())
    const norm = Math.hypot(...v)
    return v.map((x) => x / norm)
  }
  const word = (): string => `w${Math.floor(Math.exp(rnd() * Math.log(50_000)))}`
  const text = (n: number): string => Array.from({ length: n }, word).join(' ')

  const before = settle()
  let { index } = SearchIndex.open(dir, 'bench', EMBEDDING_DIM)
  const perFile = 10
  let insertMs = 0
  for (let f = 0; f < chunks / perFile; f++) {
    const vectors = Array.from({ length: perFile }, vector)
    const documents = Array.from({ length: perFile }, () => text(60))
    const parts = documents.map((d, i) => ({ startLine: i * 20 + 1, endLine: i * 20 + 20, symbol: `symbol${i}`, kind: 'function' as const, text: d }))
    const started = performance.now()
    index.setFile(`src/dir${f % 97}/file${f}.ts`, { hash: String(f), size: 1, mtimeMs: 1 }, parts, documents, vectors)
    insertMs += performance.now() - started
  }
  const memory = settle() - before
  const measure = (search = (q: string, v: Float32Array): unknown => index.search(q, v, 20), questions = 1000): Record<string, number> => {
    const times: number[] = []
    for (let i = 0; i < questions; i++) {
      const [q, v] = [text(6), vector()]
      const started = performance.now()
      search(q, v)
      times.push(performance.now() - started)
    }
    return spread(times)
  }
  const query = measure()
  const keywords = measure((q) => index.search(q, null, 50, 'keyword'))
  const graph = measure((_q, v) => index.search('', v, 50, 'vector'))
  const exact = measure((_q, v) => index.exactVectors(v, 50), 200)
  let started = performance.now()
  index.save()
  const saveMs = performance.now() - started
  const disk = fs.readdirSync(dir).reduce((s, f) => s + fs.statSync(path.join(dir, f)).size, 0)
  started = performance.now()
  index = SearchIndex.open(dir, 'bench', EMBEDDING_DIM).index
  const openMs = performance.now() - started
  if (index.chunkCount !== chunks) throw new Error(`reopened index has ${index.chunkCount} of ${chunks} chunks`)
  return {
    chunks,
    insert_ms_per_chunk: round(insertMs / chunks, 3),
    hybrid_query_ms: query,
    keyword_part_ms: keywords,
    vector_part_ms: graph,
    vector_part_by_exact_search_ms: exact,
    hybrid_query_ms_after_reopen: measure(),
    index_memory_mb: megabytes(memory),
    disk_mb: megabytes(disk),
    save_ms: round(saveMs),
    open_ms: round(openMs),
  }
}

async function repo(root: string, workers: number, dir: string): Promise<Record<string, unknown>> {
  const out = path.resolve(__dirname, '..')
  const parser = await CodeParser.create(path.join(out, 'wasm'))
  const pool = new EmbedPool({
    workerFile: path.join(out, 'workers', 'inference.worker.js'),
    workerData: embeddingModelPaths(process.env.AEGIS_MODEL_DIR ?? path.resolve('.aegis', 'models')),
    size: workers,
  })
  const { index } = SearchIndex.open(dir, EMBEDDING_MODEL_ID, EMBEDDING_DIM)
  const indexer = new Indexer({ root, index, parser, embed: (t, s): Promise<Float32Array[]> => pool.embed(t, s) })
  const built = await indexer.build()
  const peak = process.memoryUsage().rss
  const unchanged = await indexer.build()
  const questions = ['retry a failed request', 'read settings from a file', 'check whether a user is allowed', 'parse command line arguments']
  const times: number[] = []
  const exact: number[] = []
  for (let i = 0; i < 200; i++) {
    const q = questions[i % questions.length]
    let started = performance.now()
    const [v] = await pool.embed([q], undefined, true)
    index.search(q, v, 20)
    times.push(performance.now() - started)
    started = performance.now()
    index.exactVectors(v, 50)
    exact.push(performance.now() - started)
  }
  await pool.close()
  parser.dispose()
  return {
    workers,
    backend: pool.backend,
    files: built.files,
    skipped: built.skipped,
    chunks: built.chunks,
    index_seconds: round(built.durationMs / 1000),
    chunks_per_second: round(built.chunks / (built.durationMs / 1000)),
    minutes_per_10k_files: round(((built.durationMs / 60_000) * 10_000) / built.files, 2),
    rebuild_without_changes_seconds: round(unchanged.durationMs / 1000, 2),
    end_to_end_query_ms: spread(times),
    exact_vector_search_ms: spread(exact),
    process_memory_mb: megabytes(peak),
  }
}

async function main(): Promise<void> {
  silenceOrt() // the workers refuse the native runtime without it
  const { values: a, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      chunks: { type: 'string', default: '100000' },
      root: { type: 'string' },
      workers: { type: 'string', default: String(Math.max(1, Math.min(4, os.cpus().length - 1))) },
      out: { type: 'string' },
    },
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-bench-'))
  try {
    let result: Record<string, unknown>
    if (positionals[0] === 'scale') result = scale(Number(a.chunks), dir)
    else if (positionals[0] === 'repo' && a.root) result = await repo(path.resolve(a.root), Number(a.workers), dir)
    else throw new Error('usage: search-bench.cjs scale [--chunks N] | repo --root DIR [--workers N]')
    const report = JSON.stringify({ ...result, machine: machine() }, null, 2)
    process.stdout.write(`${report}\n`)
    if (a.out) fs.writeFileSync(a.out, `${report}\n`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
  process.exit(1)
})

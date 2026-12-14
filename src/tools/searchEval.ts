/**
 * Retrieval quality on CodeSearchNet (docs/results/search): indexes each
 * language's corpus with the product's own indexer and asks every question in
 * keyword, vector and hybrid mode.
 *
 *   python -m aegis_ml.codesearch fetch|build        (from ml/)
 *   node out/tools/search-eval.cjs --split validation --tune
 *   node out/tools/search-eval.cjs --split test --out docs/results/search/codesearchnet.json
 *
 * Fusion settings are chosen on `validation`; `test` only reports.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parseArgs } from 'node:util'
import { rankingScore, rankOf, type LineRange, type RankingScore } from '../core/search/retrievalMetrics'
import { reciprocalRankFusion } from '../core/search/rrf'
import { EMBEDDING_MODEL_ID, embeddingModelPaths } from '../net'
import { Indexer } from '../search/indexer'
import { EMBEDDING_DIM } from '../search/model'
import { CodeParser } from '../search/parser'
import { silenceOrt } from '../runtime/quietOrt'
import { EmbedPool } from '../search/pool'
import { SearchIndex, type SearchHit, type SearchMode } from '../search/searchIndex'

const MODES: readonly SearchMode[] = ['keyword', 'vector', 'hybrid']
const DEPTH = 50

/** Questions no code answers: they show how similar unrelated text looks to the model. */
const OFF_TOPIC = [
  'recipe for lemon cake with poppy seeds',
  'who won the football match last night',
  'best hotels near the beach in portugal',
  'symptoms of a common cold in children',
  'how to prune roses in early spring',
  'history of the roman empire in britain',
  'cheap flights to tokyo in december',
  'lyrics of a sad love song',
  'how long to boil an egg',
  'train a puppy to stop biting',
  'exercises for lower back pain',
  'what is the capital of mongolia',
  'renew a passport before travelling abroad',
  'difference between alligators and crocodiles',
  'knitting pattern for a baby hat',
  'why do leaves turn red in autumn',
]

interface Question extends LineRange {
  query: string
}

const round = (x: number, digits = 4): number => Number(x.toFixed(digits))
const shown = (s: RankingScore): Record<string, number> => ({
  'mrr@10': round(s.mrr),
  'ndcg@10': round(s.ndcg),
  'recall@10': round(s.recall),
  'top-1': round(s.top1),
})
const quantile = (xs: readonly number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length === 0 ? NaN : s[Math.min(s.length - 1, Math.floor(q * s.length))]
}

/** Functions of this many lines are longer than what the model reads. */
const LONG_FUNCTION = 25

async function main(): Promise<void> {
  silenceOrt() // the workers refuse the native runtime without it
  const { values: a } = parseArgs({
    options: {
      data: { type: 'string', default: path.join(process.env.AEGIS_DATA_DIR ?? 'data', 'codesearch') },
      split: { type: 'string', default: 'validation' },
      languages: { type: 'string', default: 'python,javascript,go,java,php,ruby' },
      workers: { type: 'string', default: String(Math.max(1, Math.min(4, os.cpus().length - 1))) },
      tune: { type: 'boolean', default: false },
      'max-tokens': { type: 'string' },
      out: { type: 'string' },
    },
  })
  const say = (m: string): void => void process.stdout.write(`${m}\n`)
  const out = path.resolve(__dirname, '..')
  const maxTokens = a['max-tokens'] ? Number(a['max-tokens']) : undefined
  const parser = await CodeParser.create(path.join(out, 'wasm'), say)
  const pool = new EmbedPool({
    workerFile: path.join(out, 'workers', 'inference.worker.js'),
    workerData: { ...embeddingModelPaths(process.env.AEGIS_MODEL_DIR ?? path.resolve('.aegis', 'models')), maxTokens },
    size: Number(a.workers),
    onWarning: say,
  })
  const ranks: Record<SearchMode, (number | null)[]> = { keyword: [], vector: [], hybrid: [] }
  const long: Record<SearchMode, (number | null)[]> = { keyword: [], vector: [], hybrid: [] }
  const tuning = new Map<string, (number | null)[]>()
  const relevant: number[] = []
  const unrelated: number[] = []
  const languages: Record<string, unknown> = {}

  for (const language of a.languages.split(',')) {
    const dir = path.join(a.data, a.split, language)
    const { index } = SearchIndex.open(path.join(a.data, 'index', a['max-tokens'] ?? 'default', a.split, language), EMBEDDING_MODEL_ID, EMBEDDING_DIM)
    const indexer = new Indexer({ root: path.join(dir, 'corpus'), index, parser, embed: (t, s): Promise<Float32Array[]> => pool.embed(t, s) })
    const built = await indexer.build()
    const questions = fs
      .readFileSync(path.join(dir, 'queries.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line): Question => {
        const q = JSON.parse(line) as { query: string; file: string; start: number; end: number }
        return { query: q.query, file: q.file, startLine: q.start, endLine: q.end }
      })
    const vectors = await pool.embed(questions.map((q) => q.query))
    const own: Record<SearchMode, (number | null)[]> = { keyword: [], vector: [], hybrid: [] }
    const times: number[] = []
    questions.forEach((q, i) => {
      for (const mode of MODES) {
        const started = performance.now()
        const hits = index.search(q.query, vectors[i], 10, mode)
        if (mode === 'hybrid') times.push(performance.now() - started)
        const rank = rankOf(hits, q)
        own[mode].push(rank)
        ranks[mode].push(rank)
        if (q.endLine - q.startLine >= LONG_FUNCTION) long[mode].push(rank)
      }
      const near = index.search(q.query, vectors[i], DEPTH, 'vector')
      relevant.push(near[0]?.similarity ?? 0)
      if (a.tune) tune(near, index.search(q.query, vectors[i], DEPTH, 'keyword'), q, tuning)
    })
    const annRecall = index.vectorRecall(vectors, 10)
    for (const v of await pool.embed(OFF_TOPIC)) unrelated.push(index.search('', v, 1, 'vector')[0]?.similarity ?? 0)
    languages[language] = {
      files: index.fileCount,
      chunks: index.chunkCount,
      questions: questions.length,
      ...Object.fromEntries(MODES.map((m) => [m, shown(rankingScore(own[m]))])),
      vector_recall_at_10_against_exact: round(annRecall),
      index_seconds: built.updated > 0 ? round(built.durationMs / 1000, 1) : undefined,
      hybrid_search_ms_p95: round(quantile(times, 0.95), 2),
    }
    say(`${a.split}/${language} ${JSON.stringify(languages[language])}`)
  }
  await pool.close()
  parser.dispose()

  const overall = Object.fromEntries(MODES.map((m) => [m, shown(rankingScore(ranks[m]))]))
  // The model reads the start of a chunk only, so these show what the cut costs.
  const longFunctions = { min_lines: LONG_FUNCTION, questions: long.hybrid.length, ...Object.fromEntries(MODES.map((m) => [m, shown(rankingScore(long[m]))])) }
  const similarity = {
    best_hit_for_questions: { p01: round(quantile(relevant, 0.01)), p05: round(quantile(relevant, 0.05)), p50: round(quantile(relevant, 0.5)) },
    best_hit_for_off_topic_questions: { p50: round(quantile(unrelated, 0.5)), p95: round(quantile(unrelated, 0.95)), max: round(Math.max(...unrelated)) },
  }
  say(`overall ${JSON.stringify(overall)}\nlong functions ${JSON.stringify(longFunctions)}\nsimilarity ${JSON.stringify(similarity)}`)
  if (a.tune) {
    const rows = [...tuning].map(([name, r]) => ({ name, ...rankingScore(r) })).sort((x, y) => y.mrr - x.mrr)
    for (const r of rows) say(`${r.name.padEnd(34)} mrr ${r.mrr.toFixed(4)} ndcg ${r.ndcg.toFixed(4)} recall ${r.recall.toFixed(4)}`)
  }
  if (a.out) {
    const report = {
      dataset: 'CodeSearchNet, documentation as the question, up to 10,000 functions per language',
      split: a.split,
      model: EMBEDDING_MODEL_ID,
      questions: ranks.hybrid.length,
      overall,
      long_functions: longFunctions,
      languages,
      similarity,
    }
    fs.mkdirSync(path.dirname(a.out), { recursive: true })
    fs.writeFileSync(a.out, JSON.stringify(report, null, 2) + '\n')
  }
}

/** Ranks of one question under every fusion setting considered. */
function tune(near: readonly SearchHit[], words: readonly SearchHit[], q: LineRange, into: Map<string, (number | null)[]>): void {
  const refs: SearchHit[] = []
  const ids = new Map<string, number>()
  const idOf = (h: SearchHit): number => {
    const key = `${h.file}:${h.startLine}:${h.endLine}`
    if (!ids.has(key)) ids.set(key, refs.push(h) - 1)
    return ids.get(key) as number
  }
  const lists = [near.map(idOf), words.map(idOf)]
  for (const depth of [20, 50])
    for (const k of [1, 2, 5, 10, 20, 60])
      for (const weight of [0.5, 0.7, 0.85, 1, 1.25, 1.5, 2]) {
        const fused = reciprocalRankFusion(
          lists.map((l) => l.slice(0, depth)),
          k,
          [weight, 1]
        ).slice(0, 10)
        const name = `depth ${depth} k ${k} vector weight ${weight}`
        const rank = rankOf(
          fused.map((f) => refs[f.id]),
          q
        )
        into.set(name, [...(into.get(name) ?? []), rank])
      }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
  process.exit(1)
})

/**
 * Search worker: owns the parser, the embedding pool and the index of one
 * workspace folder, so indexing and queries never block the extension host.
 * The host only exchanges small messages with it.
 */
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { globMatcher } from '../core/search/glob'
import { queryTerms, type Preview } from '../core/search/preview'
import { Indexer, type IndexProgress, type IndexSummary } from '../search/indexer'
import { withPreviews } from '../search/previews'
import { keepAlive } from '../runtime/keepAlive'
import { CodeParser } from '../search/parser'
import { EmbedPool } from '../search/pool'
import { SearchIndex, type SearchHit, type SearchMode } from '../search/searchIndex'
import type { WorkerStartupData } from './inference.worker'

export interface SearchWorkerData {
  root: string
  indexDir: string
  /** Identifies the embedding model; another id means a new index. */
  modelId: string
  dim: number
  wasmDir: string
  embedWorkerFile: string
  embed: WorkerStartupData
  poolSize: number
  /** Globs over root-relative paths that stay out of the index. */
  exclude: string[]
  maxChunks: number
}

export type SearchRequest =
  /** `fresh` forgets the stored index first. */
  | { type: 'build'; id: number; fresh?: boolean }
  | { type: 'cancel' }
  | { type: 'update'; id: number; files: string[] }
  | { type: 'search'; id: number; query: string; limit: number; mode: SearchMode }
  | { type: 'close'; id: number }

export type PreviewedHit = SearchHit & { preview: Preview }

export interface SearchReply {
  hits: PreviewedHit[]
  durationMs: number
  files: number
  chunks: number
}

export type SearchResponse =
  | { type: 'ready'; files: number; chunks: number; reason: string | null }
  | { type: 'progress'; progress: IndexProgress }
  | { type: 'warning'; message: string }
  | { type: 'done'; id: number; result: IndexSummary | SearchReply | null }
  | { type: 'failed'; id: number; message: string }
  | { type: 'fatal'; message: string }

async function main(): Promise<void> {
  if (!parentPort) return
  const port = parentPort
  const post = (m: SearchResponse): void => port.postMessage(m)
  const d = workerData as SearchWorkerData
  const warn = (message: string): void => post({ type: 'warning', message })

  const parser = await CodeParser.create(d.wasmDir, warn)
  const pool = new EmbedPool({ workerFile: d.embedWorkerFile, workerData: d.embed, size: d.poolSize, onWarning: warn })
  const { index, reason } = SearchIndex.open(d.indexDir, d.modelId, d.dim)
  const exclude = d.exclude.map(globMatcher)
  const indexer = new Indexer({
    root: d.root,
    index,
    parser,
    embed: (texts, signal): Promise<Float32Array[]> => pool.embed(texts, signal),
    include: (rel): boolean => !exclude.some((matches) => matches(rel)),
    maxChunks: d.maxChunks,
    onWarning: warn,
  })
  let building: AbortController | null = null

  const handle = async (m: SearchRequest): Promise<IndexSummary | SearchReply | null> => {
    switch (m.type) {
      case 'build': {
        building?.abort()
        const ac = (building = new AbortController())
        if (m.fresh) await indexer.clear()
        try {
          return await indexer.build((progress) => post({ type: 'progress', progress }), ac.signal)
        } finally {
          if (building === ac) building = null
        }
      }
      case 'update':
        return indexer.update(m.files)
      case 'search': {
        const started = performance.now()
        const vector = m.mode === 'keyword' ? null : (await pool.embed([m.query], undefined, true))[0]
        const hits = withPreviews(d.root, index.search(m.query, vector, m.limit, m.mode), queryTerms(m.query))
        return { hits, durationMs: performance.now() - started, files: index.fileCount, chunks: index.chunkCount }
      }
      case 'close':
        building?.abort()
        if (index.needsSave) index.save()
        parser.dispose()
        await pool.close()
        return null
      default:
        building?.abort()
        return null
    }
  }

  port.on('message', (m: SearchRequest) => {
    handle(m).then(
      (result) => {
        if (m.type !== 'cancel') post({ type: 'done', id: m.id, result })
      },
      (err: unknown) => {
        if (m.type !== 'cancel') post({ type: 'failed', id: m.id, message: (err as Error).message })
      }
    )
  })
  post({ type: 'ready', files: index.fileCount, chunks: index.chunkCount, reason })
}

if (!isMainThread) {
  keepAlive(main).catch((err: unknown) => {
    parentPort?.postMessage({ type: 'fatal', message: (err as Error).message } satisfies SearchResponse)
  })
}

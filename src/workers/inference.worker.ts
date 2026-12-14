/**
 * Embedding worker (ADR-0013): tokenizes, runs the sentence model, mean-pools
 * over the tokens and L2-normalises. One ORT thread per worker; the pool
 * decides how many workers there are.
 */
import * as fs from 'node:fs'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { Tokenizer } from '@huggingface/tokenizers'
import { EMBEDDING_DIM } from '../search/model'
import { keepAlive } from '../runtime/keepAlive'
import type { OrtBackend } from '../runtime/stage2Loader'
import { loadEmbeddingSession, type EmbeddingSession, type OrtTensorFactory } from './ortSession'

/** vocab_size from the same config.json — the tokenizer must match this exactly. */
export const EXPECTED_VOCAB_SIZE = 30522
/**
 * Longer inputs are truncated. Twice as many tokens took twice the time and did not find
 * more (docs/results/search); what is cut off can still be found by its words.
 */
export const MAX_TOKENS = 128
/** No window of MAX_TOKENS needs more characters than this, so the rest is never tokenized. */
const MAX_INPUT_CHARS = 4000

export type WorkerRequest = { type: 'embedBatch'; id: number; texts: string[] }

export type WorkerResponse =
  | { type: 'ready'; backend: OrtBackend }
  /** `vectors` holds texts.length × dim values. */
  | { type: 'embedBatchResult'; id: number; vectors: Float32Array; dim: number; durationMs: number }
  | { type: 'error'; id: number | 'startup'; message: string }

export interface WorkerStartupData {
  onnxPath?: string
  tokenizerJsonPath: string
  tokenizerConfigPath: string
  /** Evaluation only: cut texts shorter than MAX_TOKENS. */
  maxTokens?: number
  /** Test-only: deterministic vectors without a model. */
  fakeSession?: boolean
  /** Test-only: exit when a text contains this marker. */
  crashOn?: string
}

/** Throws loudly if the loaded tokenizer's vocab doesn't match the embedding model (§15). */
export function assertVocabSize(tokenizer: Tokenizer, expected: number = EXPECTED_VOCAB_SIZE): void {
  const actual = tokenizer.get_vocab().size
  if (actual !== expected) {
    throw new Error(
      `Tokenizer vocab size mismatch: expected ${expected}, got ${actual}. ` +
        'The tokenizer does not match the embedding model — refusing to run.'
    )
  }
}

/** Token ids of one text, at most `max` long, always ending with the separator token. */
export function encodeTruncated(tokenizer: Tokenizer, text: string, max = MAX_TOKENS): number[] {
  const ids = tokenizer.encode(text.slice(0, MAX_INPUT_CHARS)).ids
  return ids.length <= max ? ids : [...ids.slice(0, max - 1), ids[ids.length - 1]]
}

/** Mean over the tokens of one text, then unit length. */
export function meanPool(hidden: Float32Array, tokens: number, dim: number): Float32Array {
  const out = new Float32Array(dim)
  for (let t = 0; t < tokens; t++) for (let h = 0; h < dim; h++) out[h] += hidden[t * dim + h]
  let normSq = 0
  for (let h = 0; h < dim; h++) normSq += out[h] * out[h]
  const norm = Math.sqrt(normSq) || 1
  for (let h = 0; h < dim; h++) out[h] /= norm
  return out
}

async function embed(session: EmbeddingSession, tensor: OrtTensorFactory, ids: readonly number[]): Promise<Float32Array> {
  const dims = [1, ids.length]
  const outputs = await session.run({
    input_ids: tensor(BigInt64Array.from(ids, BigInt), dims),
    attention_mask: tensor(new BigInt64Array(ids.length).fill(1n), dims),
    token_type_ids: tensor(new BigInt64Array(ids.length), dims),
  })
  const output = outputs[Object.keys(outputs)[0]]
  if (output.dims.length !== 3 || output.dims[0] !== 1 || output.dims[1] !== ids.length) {
    throw new Error(`embedding model returned shape [${output.dims.join(', ')}] for a text of ${ids.length} tokens`)
  }
  return meanPool(output.data as Float32Array, ids.length, output.dims[2])
}

/**
 * One model run per text. On a single thread a padded batch is no faster (it
 * also computes the padding) and the runtime keeps the memory of the largest
 * batch: 590 MB per worker for 32 texts, against 45 MB for one.
 */
export async function embedBatch(
  session: EmbeddingSession,
  tensor: OrtTensorFactory,
  tokenizer: Tokenizer,
  texts: readonly string[],
  maxTokens?: number
): Promise<{ vectors: Float32Array; dim: number }> {
  if (!Array.isArray(texts) || texts.length === 0) throw new Error('embedBatch: texts must be a non-empty array')
  if (!texts.every((t) => typeof t === 'string' && t.length > 0)) throw new Error('embedBatch: every text must be a non-empty string')
  const rows: Float32Array[] = []
  for (const text of texts) rows.push(await embed(session, tensor, encodeTruncated(tokenizer, text, maxTokens)))
  const dim = rows[0].length
  const vectors = new Float32Array(rows.length * dim)
  rows.forEach((row, r) => vectors.set(row, r * dim))
  return { vectors, dim }
}

/**
 * Test-only stand-in for the model: every token contributes a fixed
 * pseudo-random direction, so texts sharing words get similar vectors.
 */
function fakeSession(): EmbeddingSession {
  return {
    run: async (feeds): ReturnType<EmbeddingSession['run']> => {
      const t = feeds.input_ids as { data: BigInt64Array; dims: readonly number[] }
      const [rows, seqLen] = t.dims
      const data = new Float32Array(rows * seqLen * EMBEDDING_DIM)
      for (let i = 0; i < rows * seqLen; i++) {
        let s = (Number(t.data[i]) * 2654435761) >>> 0
        for (let h = 0; h < EMBEDDING_DIM; h++) {
          s = (Math.imul(s, 1664525) + 1013904223) >>> 0
          data[i * EMBEDDING_DIM + h] = s / 2147483648 - 1
        }
      }
      return { last_hidden_state: { data, dims: [rows, seqLen, EMBEDDING_DIM] } }
    },
  }
}

async function main(): Promise<void> {
  if (!parentPort) return
  const port = parentPort
  const data = workerData as WorkerStartupData
  const tokenizer = new Tokenizer(
    JSON.parse(fs.readFileSync(data.tokenizerJsonPath, 'utf-8')),
    JSON.parse(fs.readFileSync(data.tokenizerConfigPath, 'utf-8'))
  )
  assertVocabSize(tokenizer)
  const { session, tensor, backend } = data.fakeSession
    ? { session: fakeSession(), tensor: (d: BigInt64Array, dims: readonly number[]): unknown => ({ data: d, dims }), backend: 'native' as const }
    : await loadEmbeddingSession(data.onnxPath as string)

  port.on('message', async (msg: WorkerRequest) => {
    if (data.crashOn !== undefined && msg.texts.some((t) => t.includes(data.crashOn as string))) process.exit(9)
    const started = performance.now()
    try {
      const { vectors, dim } = await embedBatch(session, tensor, tokenizer, msg.texts, data.maxTokens)
      const reply: WorkerResponse = { type: 'embedBatchResult', id: msg.id, vectors, dim, durationMs: performance.now() - started }
      port.postMessage(reply, [vectors.buffer as ArrayBuffer])
    } catch (err) {
      port.postMessage({ type: 'error', id: msg.id, message: err instanceof Error ? err.message : String(err) } satisfies WorkerResponse)
    }
  })
  port.postMessage({ type: 'ready', backend } satisfies WorkerResponse)
}

if (!isMainThread) {
  keepAlive(main).catch((err) => {
    parentPort?.postMessage({
      type: 'error',
      id: 'startup',
      message: err instanceof Error ? err.message : String(err),
    } satisfies WorkerResponse)
    throw err
  })
}

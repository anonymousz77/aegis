/**
 * Embedding worker (ADR-0013): tokenizes, runs the sentence model on padded
 * batches, mean-pools over real tokens and L2-normalises. One ORT thread per
 * worker; the pool decides how many workers there are.
 */
import * as fs from 'node:fs'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { Tokenizer } from '@huggingface/tokenizers'
import { EMBEDDING_DIM } from '../search/model'
import type { OrtBackend } from '../runtime/stage2Loader'
import { loadEmbeddingSession, type EmbeddingSession, type OrtTensorFactory } from './ortSession'

/** vocab_size from the same config.json — the tokenizer must match this exactly. */
export const EXPECTED_VOCAB_SIZE = 30522
/** Longer inputs are truncated: the model was trained on up to 256 tokens. */
export const MAX_TOKENS = 256
/** No 256-token window needs more characters than this, so the rest is never tokenized. */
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

/** Token ids of one text, at most MAX_TOKENS long, always ending with the separator token. */
export function encodeTruncated(tokenizer: Tokenizer, text: string): number[] {
  const ids = tokenizer.encode(text.slice(0, MAX_INPUT_CHARS)).ids
  return ids.length <= MAX_TOKENS ? ids : [...ids.slice(0, MAX_TOKENS - 1), ids[ids.length - 1]]
}

/** Mean over each row's real tokens, then unit length; rows × hidden values. */
export function poolRows(hidden: Float32Array, rows: number, seqLen: number, dim: number, lengths: readonly number[]): Float32Array {
  const out = new Float32Array(rows * dim)
  for (let r = 0; r < rows; r++) {
    const base = r * dim
    for (let t = 0; t < lengths[r]; t++) {
      const at = (r * seqLen + t) * dim
      for (let h = 0; h < dim; h++) out[base + h] += hidden[at + h]
    }
    let normSq = 0
    for (let h = 0; h < dim; h++) normSq += out[base + h] * out[base + h]
    const norm = Math.sqrt(normSq) || 1
    for (let h = 0; h < dim; h++) out[base + h] /= norm
  }
  return out
}

export async function embedBatch(
  session: EmbeddingSession,
  tensor: OrtTensorFactory,
  tokenizer: Tokenizer,
  texts: readonly string[]
): Promise<{ vectors: Float32Array; dim: number }> {
  if (!Array.isArray(texts) || texts.length === 0) throw new Error('embedBatch: texts must be a non-empty array')
  if (!texts.every((t) => typeof t === 'string' && t.length > 0)) throw new Error('embedBatch: every text must be a non-empty string')
  const encoded = texts.map((t) => encodeTruncated(tokenizer, t))
  const rows = texts.length
  const seqLen = Math.max(...encoded.map((e) => e.length))
  const ids = new BigInt64Array(rows * seqLen)
  const mask = new BigInt64Array(rows * seqLen)
  encoded.forEach((e, r) =>
    e.forEach((id, t) => {
      ids[r * seqLen + t] = BigInt(id)
      mask[r * seqLen + t] = 1n
    })
  )
  const outputs = await session.run({
    input_ids: tensor(ids, [rows, seqLen]),
    attention_mask: tensor(mask, [rows, seqLen]),
    token_type_ids: tensor(new BigInt64Array(rows * seqLen), [rows, seqLen]),
  })
  const output = outputs[Object.keys(outputs)[0]]
  const dim = output.dims[2]
  if (output.dims.length !== 3 || output.dims[0] !== rows || output.dims[1] !== seqLen) {
    throw new Error(`embedding model returned shape [${output.dims.join(', ')}] for ${rows} texts of ${seqLen} tokens`)
  }
  return { vectors: poolRows(output.data as Float32Array, rows, seqLen, dim, encoded.map((e) => e.length)), dim }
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
      const { vectors, dim } = await embedBatch(session, tensor, tokenizer, msg.texts)
      const reply: WorkerResponse = { type: 'embedBatchResult', id: msg.id, vectors, dim, durationMs: performance.now() - started }
      port.postMessage(reply, [vectors.buffer as ArrayBuffer])
    } catch (err) {
      port.postMessage({ type: 'error', id: msg.id, message: err instanceof Error ? err.message : String(err) } satisfies WorkerResponse)
    }
  })
  port.postMessage({ type: 'ready', backend } satisfies WorkerResponse)
}

if (!isMainThread) {
  main().catch((err) => {
    parentPort?.postMessage({
      type: 'error',
      id: 'startup',
      message: err instanceof Error ? err.message : String(err),
    } satisfies WorkerResponse)
    throw err
  })
}

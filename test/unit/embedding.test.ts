import * as fs from 'node:fs'
import * as path from 'node:path'
import { Tokenizer } from '@huggingface/tokenizers'
import { describe, expect, it } from 'vitest'
import { assertVocabSize, embedBatch, encodeTruncated, MAX_TOKENS, meanPool } from '../../src/workers/inference.worker'
import type { EmbeddingSession } from '../../src/workers/ortSession'

const FIXTURES = path.resolve(__dirname, '../fixtures/tokenizer')
const tokenizerJson = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'tokenizer.json'), 'utf-8'))
const tokenizerConfig = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'tokenizer_config.json'), 'utf-8'))
const makeTokenizer = (): Tokenizer => new Tokenizer(structuredClone(tokenizerJson), tokenizerConfig)

interface FakeTensor {
  data: BigInt64Array
  dims: readonly number[]
}
const tensor = (data: BigInt64Array, dims: readonly number[]): FakeTensor => ({ data, dims })

/** hidden state of token t = [id, t]; records what the model was given. */
function recordingSession(): EmbeddingSession & { feeds: Record<string, FakeTensor>[] } {
  const feeds: Record<string, FakeTensor>[] = []
  return {
    feeds,
    run: async (f): ReturnType<EmbeddingSession['run']> => {
      const given = f as Record<string, FakeTensor>
      feeds.push(given)
      const [rows, len] = given.input_ids.dims
      const data = new Float32Array(rows * len * 2)
      for (let i = 0; i < rows * len; i++) {
        data[i * 2] = Number(given.input_ids.data[i])
        data[i * 2 + 1] = i % len
      }
      return { last_hidden_state: { data, dims: [rows, len, 2] } }
    },
  }
}

describe('assertVocabSize', () => {
  it('passes for the real tokenizer and throws for a mismatched vocabulary', () => {
    expect(() => assertVocabSize(makeTokenizer())).not.toThrow()
    const truncated = structuredClone(tokenizerJson)
    for (const key of Object.keys(truncated.model.vocab).slice(100)) delete truncated.model.vocab[key]
    expect(() => assertVocabSize(new Tokenizer(truncated, tokenizerConfig))).toThrow(/vocab size mismatch/i)
  })
})

describe('encodeTruncated', () => {
  it('keeps short texts and cuts long ones to the model limit with the separator last', () => {
    const t = makeTokenizer()
    const short = encodeTruncated(t, 'hello world')
    expect(short[0]).toBe(101)
    expect(short.at(-1)).toBe(102)
    const long = encodeTruncated(t, 'hello world '.repeat(2000))
    expect(long).toHaveLength(MAX_TOKENS)
    expect(long.at(-1)).toBe(102)
  })
})

describe('meanPool', () => {
  it('averages the tokens and normalises the result', () => {
    const pool = (hidden: number[]): number[] => Array.from(meanPool(Float32Array.from(hidden), hidden.length / 2, 2), (x) => +x.toFixed(4))
    expect(pool([1, 0, 0, 1])).toEqual([0.7071, 0.7071])
    expect(pool([3, 4])).toEqual([0.6, 0.8])
    expect(pool([0, 0])).toEqual([0, 0])
  })
})

describe('embedBatch', () => {
  it('runs every text on its own, without padding', async () => {
    const session = recordingSession()
    const { vectors, dim } = await embedBatch(session, tensor, makeTokenizer(), ['one', 'one two three four'])
    expect(dim).toBe(2)
    expect(vectors).toHaveLength(4)
    expect(session.feeds).toHaveLength(2)
    expect(session.feeds[0].input_ids.dims).toEqual([1, 3])
    for (const { input_ids: ids, attention_mask: mask, token_type_ids: types } of session.feeds) {
      expect(ids.data).toHaveLength(ids.dims[1])
      expect(mask.data.every((x) => x === 1n)).toBe(true)
      expect(types.data.every((x) => x === 0n)).toBe(true)
    }
  })

  it('gives a text the same vector alone and inside a batch', async () => {
    const t = makeTokenizer()
    const alone = await embedBatch(recordingSession(), tensor, t, ['one'])
    const batched = await embedBatch(recordingSession(), tensor, t, ['one', 'a much longer second text here'])
    expect(Array.from(batched.vectors.slice(0, 2))).toEqual(Array.from(alone.vectors))
  })

  it('rejects empty batches, empty texts and unexpected model output', async () => {
    const t = makeTokenizer()
    await expect(embedBatch(recordingSession(), tensor, t, [])).rejects.toThrow(/non-empty array/)
    await expect(embedBatch(recordingSession(), tensor, t, ['a', ''])).rejects.toThrow(/non-empty string/)
    const wrong: EmbeddingSession = { run: async () => ({ x: { data: new Float32Array(4), dims: [1, 4] } }) }
    await expect(embedBatch(wrong, tensor, t, ['a'])).rejects.toThrow(/shape/)
  })
})

import { describe, expect, it } from 'vitest'
import { Bm25Index } from '../../../src/core/search/bm25'
import { codeTokens } from '../../../src/core/search/tokens'

describe('codeTokens', () => {
  it('splits identifiers and keeps the whole name', () => {
    expect(codeTokens('parseHTTPResponse')).toEqual(['parsehttpresponse', 'parse', 'http', 'response'])
    expect(codeTokens('max_retry_count2')).toEqual(['max_retry_count2', 'max', 'retry', 'count', '2'])
    expect(codeTokens('how are failed requests retried?')).toEqual(['failed', 'request', 'retried'])
  })

  it('folds plurals so "requests" finds "request", but leaves short words and "ss" alone', () => {
    expect(codeTokens('classes addresses bus pass queries')).toEqual(['class', 'address', 'bus', 'pass', 'query'])
  })
})

describe('Bm25Index', () => {
  const docs = [
    'function retryRequest(req) { return backoff(req) }',
    'class UserRepository { findById(id) {} }',
    'const parseConfig = (raw) => JSON.parse(raw)',
    'function retry(times) { for (;;) {} }',
  ]
  const build = (): Bm25Index => {
    const ix = new Bm25Index()
    docs.forEach((d, i) => ix.add(i, d))
    return ix
  }

  it('ranks documents with rarer and more matching terms first', () => {
    expect(build().search('retry a failed request', 10).map((r) => r.id)).toEqual([0, 3])
    expect(build().search('find user by id', 10)[0].id).toBe(1)
    expect(build().search('nothing matches zzz', 10)).toEqual([])
  })

  it('computes the BM25 score (k1 = 1.2, b = 0.75)', () => {
    const ix = new Bm25Index()
    ix.add(7, 'alpha alpha beta')
    ix.add(9, 'gamma')
    const idf = Math.log(1 + (2 - 1 + 0.5) / (1 + 0.5))
    const tf = (2 * 2.2) / (2 + 1.2 * (1 - 0.75 + (0.75 * 3) / 2))
    expect(ix.search('alpha', 1)[0].score).toBeCloseTo(idf * tf, 6)
  })

  it('forgets removed documents and can be rebuilt from its serialised form', () => {
    const ix = build()
    ix.remove(0)
    expect(ix.search('retry request', 10).map((r) => r.id)).toEqual([3])
    expect(ix.size).toBe(3)
    const copy = Bm25Index.deserialize(ix.serialize())
    expect(copy.search('retry request', 10)).toEqual(ix.search('retry request', 10))
    copy.add(0, docs[0])
    expect(copy.search('backoff', 10).map((r) => r.id)).toEqual([0])
  })

  it('handles terms that collide with Object properties', () => {
    const ix = new Bm25Index()
    ix.add(1, 'constructor toString __proto__ hasOwnProperty')
    expect(ix.search('constructor', 5).map((r) => r.id)).toEqual([1])
  })

  it('rejects damaged data', () => {
    const bytes = build().serialize()
    expect(() => Bm25Index.deserialize(bytes.slice(0, bytes.length - 4))).toThrow(/corrupt/)
    expect(() => Bm25Index.deserialize(new Uint8Array([1, 2]))).toThrow(/corrupt/)
  })
})

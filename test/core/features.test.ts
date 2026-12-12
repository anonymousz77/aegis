import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { extractCandidates } from '../../src/core/secrets/candidates'
import { featurize, tokenFeatures, pathFeatures, FEATURE_NAMES, FEATURE_COUNT } from '../../src/core/secrets/features'

const idx = (n: (typeof FEATURE_NAMES)[number]): number => FEATURE_NAMES.indexOf(n)

function features(text: string, path = '/repo/src/app.ts'): number[][] {
  return featurize(text, path, extractCandidates(text))
}

describe('stage-2 features', () => {
  it('has a fixed, unique, ordered schema', () => {
    expect(new Set(FEATURE_NAMES).size).toBe(FEATURE_COUNT)
    expect(tokenFeatures('abc').length + 23).toBe(FEATURE_COUNT)
  })

  it('token shape: hex hash, uuid, jwt, version, path, placeholder', () => {
    const sha = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
    const t = tokenFeatures(sha)
    expect(t[idx('charset_hex')]).toBe(1)
    expect(t[idx('is_hex_hash_len')]).toBe(1)
    expect(tokenFeatures('123e4567-e89b-12d3-a456-426614174000')[idx('is_uuid')]).toBe(1)
    expect(tokenFeatures('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc')[idx('looks_like_jwt')]).toBe(1)
    expect(tokenFeatures('v1.24.3')[idx('looks_like_version')]).toBe(1)
    expect(tokenFeatures('src/components/Button.tsx')[idx('looks_like_path')]).toBe(1)
    expect(tokenFeatures('YOUR_API_KEY_HERE_PLEASE')[idx('placeholder_like')]).toBe(1)
    expect(tokenFeatures('xxxxxxxxxxxxxxxxxxxx')[idx('longest_same_run')]).toBe(20)
    expect(tokenFeatures('ab12345cd')[idx('longest_digit_run')]).toBe(5)
    expect(tokenFeatures('abc_defgh-ij')[idx('n_segments')]).toBe(3)
    expect(tokenFeatures('abc_defgh-ij')[idx('max_segment_len')]).toBe(5)
    expect(tokenFeatures('sk_live_abc')[idx('has_prefix_shape')]).toBe(1)
    expect(tokenFeatures('sk_live_abc')[idx('prefix_len')]).toBe(2)
  })

  it('natural language scores higher bigram naturalness than random', () => {
    const nat = tokenFeatures('thereisnothingtoseehere')[idx('common_bigram_ratio')]
    const rnd = tokenFeatures('qzxkvjwpfgmbtdlrnhcy')[idx('common_bigram_ratio')]
    expect(nat).toBeGreaterThan(rnd)
  })

  it('context: identifiers, comments, URLs, integrity prefixes, data URIs', () => {
    const tok = 'Zm9vYmFyYmF6cXV4cXV1eA'
    const [cred] = features(`const apiSecret = "${tok}"`)
    expect(cred[idx('ident_credential')]).toBe(1)
    const [benign] = features(`const sha256Hash = "${tok}"`)
    expect(benign[idx('ident_benign')]).toBe(1)
    const [fake] = features(`const fakeToken = "${tok}"`)
    expect(fake[idx('ident_downgrade')]).toBe(1)
    const [comment] = features(`// token: "${tok}"`)
    expect(comment[idx('in_comment')]).toBe(1)
    const [url] = features(`fetchUrl("https://api.example.com/v1?key=${tok}")`)
    expect(url[idx('in_url')]).toBe(1)
    const [integ] = features(`"integrity": "sha512-${tok}=="`)
    expect(integ[idx('prefix_integrity')]).toBe(1)
    expect(integ[idx('line_benign_kw')]).toBe(1)
    const [data] = features(`img = "data:image/png;base64,${tok}"`)
    expect(data[idx('in_data_uri')]).toBe(1)
  })

  it('path classification', () => {
    expect(pathFeatures('/r/package-lock.json')).toMatchObject({ lockfile: 1, config: 1 })
    expect(pathFeatures('/r/go.sum').lockfile).toBe(1)
    expect(pathFeatures('/r/.env.production')).toMatchObject({ env: 1, config: 1 })
    expect(pathFeatures('/r/README.md').docs).toBe(1)
    expect(pathFeatures('/r/dist/app.min.js').minified).toBe(1)
    expect(pathFeatures('/r/src/__tests__/a.test.ts')).toMatchObject({ test: 1, source: 1 })
  })

  it('counts candidates on the same line and repeats in the file', () => {
    const tok = 'Zm9vYmFyYmF6cXV4cXV1eA'
    const rows = features(`a = ["${tok}", "${tok}"]\nb = "${tok}"`)
    expect(rows[0][idx('candidates_on_line')]).toBe(2)
    expect(rows[2][idx('candidates_on_line')]).toBe(1)
    expect(rows[0][idx('token_repeats')]).toBe(3)
  })

  it('property: vectors are finite and fixed-length for arbitrary input', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), fc.constantFrom('/a.ts', '/b/.env', '/c/yarn.lock', 'x'), (text, p) => {
        for (const v of features(text, p)) {
          expect(v).toHaveLength(FEATURE_COUNT)
          expect(v.every(Number.isFinite)).toBe(true)
        }
      }),
      { numRuns: 300 }
    )
  })
})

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
    expect(tokenFeatures('abc').length + 35).toBe(FEATURE_COUNT)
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

  it('measures how many look-alike tokens a file holds (IDs in data files vs a lone secret)', () => {
    const ids = Array.from({ length: 32 }, (_, i) => `"id": "${(0x1234567890abc0 + i * 7919).toString(16).padStart(16, 'a')}"`)
    const many = features(`[${ids.join(',\n')}]`, '/r/data.json')
    expect(many[0][idx('same_shape_log2')]).toBe(5) // 32 tokens of one shape
    expect(many[0][idx('same_shape_frac')]).toBe(1)
    expect(many[0][idx('file_candidates_log2')]).toBeCloseTo(Math.log2(33))
    const [lone] = features('const apiKey = "Zm9vYmFyYmF6cXV4cXV1eA"')
    expect(lone[idx('same_shape_log2')]).toBe(0)
  })

  it('sees multi-line base64 blobs and PEM blocks', () => {
    const l = (c: string): string => c.repeat(8) + 'Ab1+Xy9/'.repeat(6)
    const cert = `x = \`-----BEGIN CERTIFICATE-----\nk = "${l('M')}"\nk = "${l('N')}"\nk = "${l('P')}"\n-----END CERTIFICATE-----\``
    const rows = featurize(cert, '/r/a.ts', extractCandidates(cert).filter((c) => c.token.length === 56))
    expect(rows.map((r) => r[idx('blob_neighbours')])).toEqual([1, 2, 1])
    expect(rows[1][idx('pem_public')]).toBe(1)
    expect(rows[1][idx('pem_private')]).toBe(0)
    const key = cert.replaceAll('CERTIFICATE', 'RSA PRIVATE KEY')
    const priv = featurize(key, '/r/a.ts', extractCandidates(key).filter((c) => c.token.length === 56))
    expect(priv[1][idx('pem_private')]).toBe(1)
    const after = `${cert}\nconst k = "${l('Q')}"`
    const last = featurize(after, '/r/a.ts', extractCandidates(after)).at(-1)!
    expect(last[idx('pem_public')]).toBe(0)
  })

  it('separates identifiers that name a credential from ones that only mention it', () => {
    const tok = 'Zm9vYmFyYmF6cXV4cXV1eA'
    const tail = (id: string): number => features(`${id} = "${tok}"`)[0][idx('ident_credential_tail')]
    for (const id of ['apiKey', 'API_KEY', 'stripeSecret', 'db_password', 'githubToken', 'SECRET_KEY_BASE']) expect(tail(id)).toBe(1)
    for (const id of ['tokenType', 'passwordField', 'authUrl', 'secretName', 'primaryKeyColumn', 'monkey']) expect(tail(id)).toBe(0)
  })

  it('token shape v3: word-like segments and sequential alphabets', () => {
    expect(tokenFeatures('vscode-language-server-protocol')[idx('word_segment_frac')]).toBeGreaterThan(0.8)
    expect(tokenFeatures('getUserAccountSettingsHandler')[idx('word_segment_frac')]).toBeGreaterThan(0.8)
    expect(tokenFeatures('qX7zK9vB2mN4pL8wR3tY')[idx('word_segment_frac')]).toBeLessThan(0.2)
    expect(tokenFeatures('ABCDEFGHIJKLMNOPQRSTUVWXYZ')[idx('sequential_run')]).toBe(26)
    expect(tokenFeatures('qX7zK9vB2mN4pL8wR3tY')[idx('sequential_run')]).toBeLessThan(4)
  })

  it('context v3: assertions, codecs, neighbouring lines and data files', () => {
    const tok = 'Zm9vYmFyYmF6cXV4cXV1eA'
    expect(features(`assertEquals("${tok}", x)`)[0][idx('line_assert_kw')]).toBe(1)
    expect(features(`Base64.decode("${tok}")`)[0][idx('line_codec_kw')]).toBe(1)
    expect(features(`# api key for billing\nvalue = "${tok}"`)[0][idx('near_credential_kw')]).toBe(1)
    // A whole commit hash is never proposed behind such a word; other pins are.
    const pinned = 'release-2024-06-17-hotfix-b'
    for (const pin of [`ref: ${pinned}`, `  rev = "${pinned}"`, `commit: "${pinned}"`, `git checkout "${pinned}"`, `"gitHead": "${pinned}"`]) {
      expect(features(pin, '/r/ci.yml')[0][idx('git_ref_ctx')]).toBe(1)
    }
    for (const other of [`secret: ${pinned}`, `preference: ${pinned}`, `apiKey = "${pinned}"`]) {
      expect(features(other, '/r/ci.yml')[0][idx('git_ref_ctx')]).toBe(0)
    }
    expect(features(`# the answer\nvalue = "${tok}"`)[0][idx('near_credential_kw')]).toBe(0)
    expect(features(`"${tok}"`, '/r/__snapshots__/a.test.ts.snap')[0][idx('path_data')]).toBe(1)
    expect(features(`"${tok}"`, '/r/src/a.ts')[0][idx('path_data')]).toBe(0)
  })

  it('values have at most six decimals, exactly as the training data stores them', () => {
    const value = ['q7Zp2Lx9', 'Vt4Rk8Wm', '1Yc6Nb3Hd5'].join('')
    const rows = features(`const apiKey = "${value}"\nconst other = "some/longer/path_to.thing"`)
    expect(rows.length).toBeGreaterThan(1)
    for (const v of rows.flat()) expect(v).toBe(Number(v.toFixed(6)))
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

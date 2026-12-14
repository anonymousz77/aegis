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
    expect(tokenFeatures('abc').length + 43).toBe(FEATURE_COUNT)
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

  it('context v7: passwords in URLs', () => {
    const url = (user: string, password: string, host: string): number[] => {
      const text = `DATABASE_URL=postgres://${user}:${password}@${host}/app`
      const candidates = extractCandidates(text)
      return featurize(text, '/repo/.env', candidates)[candidates.findIndex((c) => c.token === password)]
    }
    const strong = ['k7Qz9', 'mB2xV', 'c4Lt8'].join('')
    const real = url('app', strong, 'db.acme.io:5432')
    expect(real[idx('in_url_password')]).toBe(1)
    expect(real[idx('url_host_local')]).toBe(0)
    expect(real[idx('url_password_is_user')]).toBe(0)
    expect(real[idx('default_password')]).toBe(0)
    for (const host of ['localhost', 'localhost:5432', '127.0.0.1:3306', '[::1]:6379', 'host', 'hostname:21', 'example.com', 'db.example.org', 'my-server', 'a.test:80']) {
      expect(url('app', strong, host)[idx('url_host_local')], host).toBe(1)
    }
    for (const host of ['db', 'example.com.acme.io', 'localhost.acme.io', 'testing.acme.io', 'hosted.io']) {
      expect(url('app', strong, host)[idx('url_host_local')], host).toBe(0)
    }
    expect(url('postgres', 'Postgres', 'db')[idx('url_password_is_user')]).toBe(1)
    expect(features(`const apiKey = "${strong}${strong}"`)[0][idx('in_url_password')]).toBe(0)
  })

  describe('context v8', () => {
    const tok = 'Zm9vYmFyYmF6cXV4cXV1eA'
    const last = (text: string, name: (typeof FEATURE_NAMES)[number]): number => features(text).at(-1)![idx(name)]

    it('names of things that are public: projects, traces, alphabets', () => {
      for (const id of ['projectId', 'PROJECT_2', 'boundary', 'traceId', 'deviceNumber', 'BASE62_ALPHABET', 'expected', 'Content-Type']) {
        expect(last(`"${id}": "${tok}"`, 'ident_public'), id).toBe(1)
      }
      for (const id of ['projectKey', 'value', 'data', 'apiToken', 'trace_secret', 'header']) {
        expect(last(`"${id}": "${tok}"`, 'ident_public'), id).toBe(0)
      }
    })

    it('a token that is itself the name of an entry', () => {
      for (const text of [`{ "${tok}": 3 }`, `'${tok}' => $baseDir . '/a.php',`, `map["${tok}"] = load()`]) {
        expect(last(text, 'is_map_key'), text).toBe(1)
      }
      for (const text of [`key = "${tok}"`, `live ? "${tok}" : "none"`, `{ "a": "${tok}" }`, `map["a"] == "${tok}"`, `curl -H "x: ${tok}:"`]) {
        expect(last(text, 'is_map_key'), text).toBe(0)
      }
    })

    it('file names', () => {
      expect(last('"token": "Purple7/v4/15/29/8c/mzl.ilzvldfr.png"', 'file_extension')).toBe(1)
      expect(last('x = "2a912f38-5dbc-4fc3-a5b3-1bf184b2b021.ipa"', 'file_extension')).toBe(1)
      expect(last(`x = "${tok}"`, 'file_extension')).toBe(0)
      expect(last('x = "eyJhbGciOi.eyJzdWIiOi.c2lnbmF0"', 'file_extension')).toBe(0)
    })

    it('base64 that only holds text', () => {
      const share = (text: string): number => last(`x = "${Buffer.from(text, 'latin1').toString('base64')}"`, 'decoded_text')
      expect(share('Lorem ipsum dolor sit')).toBe(1)
      expect(share('{"test":"data"}')).toBe(1)
      expect(share('\x00\x01\x02\x03\x04\x05\x06\x07\x08\x0b\x0c\x0e\x0f')).toBe(0)
      expect(last('x = "some-words.and.dots"', 'decoded_text')).toBe(0)
    })
  })

  it('recognises the passwords of examples and default installations', () => {
    for (const word of ['password', 'Password123!', 'p@ssw0rd', 'passw0rd', 'secret', 's3cr3t', 'changeme', 'admin123', 'root', 'test-password', 'mysecretpassword', 'postgres', 'guest', 'letmein!', 'foobar']) {
      expect(tokenAt(word), word).toBe(1)
    }
    for (const word of ['Sunset42!river', 'k7Qz9mB2xVc4', 'administration', 'secretary-general', 'rooted', 'passenger1']) {
      expect(tokenAt(word), word).toBe(0)
    }
    function tokenAt(password: string): number {
      const text = password.includes('@') ? `password = "${password}"` : `url = "redis://x:${password}@cache"`
      const candidates = extractCandidates(text)
      return featurize(text, '/a.ts', candidates)[candidates.findIndex((c) => c.token === password)][idx('default_password')]
    }
  })

  it('looks at a bounded part of very long lines, whatever surrounds it', () => {
    const tok = 'Zm9vYmFyYmF6cXV4cXV1eA'
    const far = 'x;'.repeat(1000)
    const [near, distant] = [features(`expect;y("${tok}")${far}`), features(`expect;${far}y("${tok}")`)].map((r) => r[r.length - 1])
    expect(near[idx('line_assert_kw')]).toBe(1)
    expect(distant[idx('line_assert_kw')]).toBe(0)
    expect(distant[idx('line_len_log2')]).toBeGreaterThan(10)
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

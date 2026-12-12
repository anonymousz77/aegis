import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { extractCandidates, MAX_CANDIDATES_PER_FILE, MIN_CANDIDATE_LENGTH } from '../../src/core/secrets/candidates'
import { FAKE_GITHUB_PAT, FAKE_HIGH_ENTROPY_TOKEN } from '../helpers/fakeSecrets'

describe('extractCandidates', () => {
  it('proposes quoted tokens with their exact span and quote kind', () => {
    const text = `const a = "${FAKE_GITHUB_PAT}"\nconst b = '${FAKE_HIGH_ENTROPY_TOKEN}'\n`
    const c = extractCandidates(text)
    expect(c.map((x) => x.token)).toEqual([FAKE_GITHUB_PAT, FAKE_HIGH_ENTROPY_TOKEN])
    for (const x of c) expect(text.slice(x.start, x.end)).toBe(x.token)
    expect(c.map((x) => x.quote)).toEqual([1, 2])
    expect(c.every((x) => x.origin === 'string')).toBe(true)
  })

  it('splits quoted strings with spaces (e.g. Authorization headers)', () => {
    const text = `headers = { Authorization: "Bearer ${FAKE_HIGH_ENTROPY_TOKEN}" }`
    const c = extractCandidates(text)
    expect(c.map((x) => x.token)).toContain(FAKE_HIGH_ENTROPY_TOKEN)
  })

  it('proposes bare assignment values (.env, YAML)', () => {
    const text = `API_TOKEN=${FAKE_HIGH_ENTROPY_TOKEN}\nkey: ${FAKE_HIGH_ENTROPY_TOKEN}x\n`
    const c = extractCandidates(text)
    expect(c.filter((x) => x.origin === 'assignment').map((x) => x.token)).toEqual([
      FAKE_HIGH_ENTROPY_TOKEN,
      FAKE_HIGH_ENTROPY_TOKEN + 'x',
    ])
  })

  it('accepts short or symbol-rich values only behind a credential identifier', () => {
    const pw = 'Tr0ub4dor&3!'
    expect(extractCandidates(`db_password = "${pw}"`).map((x) => [x.token, x.origin])).toEqual([[pw, 'keyword']])
    expect(extractCandidates(`DB_PASSWORD=${pw}`).map((x) => [x.token, x.origin])).toEqual([[pw, 'keyword']])
    expect(extractCandidates(`greeting = "${pw}"`)).toEqual([])
    expect(extractCandidates(`password = "short"`)).toEqual([])
  })

  it('proposes the password of a URL with credentials, whatever its charset and length', () => {
    const pw = 'p4$s!w0rd'
    for (const text of [`const dsn = "postgres://admin:${pw}@db.internal:5432/app"`, `DATABASE_URL=mysql://root:${pw}@10.0.0.1/x`]) {
      const c = extractCandidates(text).find((x) => x.token === pw)
      expect(c?.origin).toBe('keyword')
      expect(text.slice(c!.start, c!.end)).toBe(pw)
    }
    expect(extractCandidates('see https://example.com:8080/a@b').map((x) => x.token)).not.toContain('8080/a')
  })

  it('proposes symbol-rich random literals without a credential identifier (Django-style keys)', () => {
    const key = ['x9$k2(m)w7_q', '!e4r&z8t*u3i', '=o5p^l6j#h1g', 'f+d0s-a@'].join('')
    expect(extractCandidates(`value = "${key}"`).map((x) => x.token)).toContain(key)
    for (const code of ['div.card > a:hover, div.card > b', '${user.name}-${user.id}-x9', 'https://example.com/a?b=c&d=1', 'Hello, world! How are you?']) {
      expect(extractCandidates(`value = "${code}"`).map((x) => x.token)).not.toContain(code)
    }
  })

  it('ignores short tokens and multi-line strings', () => {
    expect(extractCandidates(`x = "abc123"`)).toEqual([])
    expect(extractCandidates(`x = "${'a'.repeat(MIN_CANDIDATE_LENGTH - 1)}"`)).toEqual([])
  })

  it('caps the number of candidates per file', () => {
    const text = Array.from({ length: MAX_CANDIDATES_PER_FILE + 50 }, (_, i) => `k${i} = "${String(i).padStart(20, 'q')}"`).join('\n')
    expect(extractCandidates(text)).toHaveLength(MAX_CANDIDATES_PER_FILE)
  })

  it('property: every span is inside the text and reproduces the token', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), (text) => {
        for (const c of extractCandidates(text)) {
          expect(c.start).toBeGreaterThanOrEqual(0)
          expect(c.end).toBeLessThanOrEqual(text.length)
          expect(text.slice(c.start, c.end)).toBe(c.token)
        }
      }),
      { numRuns: 300 }
    )
  })

  it('property: spans are unique and sorted', () => {
    fc.assert(
      fc.property(fc.array(fc.stringMatching(/^[A-Za-z0-9+/=_-]{0,40}$/), { maxLength: 20 }), (tokens) => {
        const text = tokens.map((t, i) => (i % 2 ? `v${i} = "${t}"` : `V${i}=${t}`)).join('\n')
        const c = extractCandidates(text)
        const keys = c.map((x) => `${x.start}:${x.end}`)
        expect(new Set(keys).size).toBe(keys.length)
        expect([...c].sort((a, b) => a.start - b.start)).toEqual(c)
      })
    )
  })
})

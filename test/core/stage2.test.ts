import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { FEATURE_COUNT, FEATURE_NAMES, FEATURE_SCHEMA_VERSION } from '../../src/core/secrets/features'
import { scan, scanRules } from '../../src/core/secrets/pipeline'
import {
  calibrate,
  decide,
  MODEL_VENDOR,
  parseStage2Meta,
  scanWithStage2,
  Stage2MetaError,
  type ScoredCandidate,
  type Stage2Meta,
  type Stage2Model,
} from '../../src/core/secrets/stage2'
import { FAKE_GITHUB_PAT, FAKE_HIGH_ENTROPY_TOKEN } from '../helpers/fakeSecrets'

function validMeta(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: FEATURE_SCHEMA_VERSION,
    feature_names: [...FEATURE_NAMES],
    input: 'input',
    output: 'probabilities',
    calibration: { method: 'isotonic', x: [0, 0.5, 1], y: [0, 0.6, 1] },
    threshold: 0.5,
    threshold_high: 0.9,
    sha256: 'a'.repeat(64),
    bytes: 10,
    ...over,
  }
}

const meta = parseStage2Meta(validMeta())

/** A scorer whose raw probability depends only on the candidate's feature vector length (`len` is feature 0). */
function scorerFrom(byLength: (len: number) => number): Stage2Model {
  return {
    meta,
    scorer: {
      async scoreRaw(features: Float32Array, rows: number): Promise<Float32Array> {
        const out = new Float32Array(rows)
        for (let r = 0; r < rows; r++) out[r] = byLength(features[r * FEATURE_COUNT])
        return out
      },
    },
  }
}

describe('parseStage2Meta', () => {
  it('accepts metadata that matches the compiled schema', () => {
    expect(meta.threshold).toBe(0.5)
    expect(meta.calibration.x).toEqual([0, 0.5, 1])
  })

  it.each([
    ['schema version', { schema_version: FEATURE_SCHEMA_VERSION + 1 }, /feature schema/],
    ['feature order', { feature_names: [...FEATURE_NAMES].reverse() }, /feature names/],
    ['feature count', { feature_names: FEATURE_NAMES.slice(1) }, /feature names/],
    ['calibration', { calibration: { method: 'platt', x: [], y: [] } }, /isotonic/],
    ['empty table', { calibration: { method: 'isotonic', x: [], y: [] } }, /non-empty/],
    ['non-monotone table', { calibration: { method: 'isotonic', x: [0, 1], y: [1, 0] } }, /non-decreasing/],
    ['threshold range', { threshold: 1.5 }, /probability/],
    ['threshold order', { threshold: 0.9, threshold_high: 0.5 }, /threshold_high/],
    ['hash', { sha256: 'xyz' }, /sha256/],
  ])('rejects a wrong %s', (_label, over, msg) => {
    expect(() => parseStage2Meta(validMeta(over))).toThrow(Stage2MetaError)
    expect(() => parseStage2Meta(validMeta(over))).toThrow(msg)
  })

  it('rejects non-objects', () => {
    expect(() => parseStage2Meta(null)).toThrow(Stage2MetaError)
  })
})

describe('calibrate', () => {
  const table = { x: [0.1, 0.2, 0.2, 0.6], y: [0.0, 0.3, 0.5, 0.9] }

  it('clips outside the fitted range and interpolates inside (numpy.interp semantics)', () => {
    expect(calibrate(0, table)).toBe(0)
    expect(calibrate(1, table)).toBe(0.9)
    expect(calibrate(0.15, table)).toBeCloseTo(0.15)
    expect(calibrate(0.4, table)).toBeCloseTo(0.7)
    expect(calibrate(0.2, table)).toBe(0.5)
  })

  it('property: monotone non-decreasing and within [y0, yN]', () => {
    fc.assert(
      fc.property(fc.double({ min: -1, max: 2, noNaN: true }), fc.double({ min: -1, max: 2, noNaN: true }), (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a]
        expect(calibrate(lo, table)).toBeLessThanOrEqual(calibrate(hi, table))
        expect(calibrate(a, table)).toBeGreaterThanOrEqual(0)
        expect(calibrate(a, table)).toBeLessThanOrEqual(0.9)
      })
    )
  })
})

function cand(token: string, start: number, probability: number): ScoredCandidate {
  return { token, start, end: start + token.length, quote: 1, origin: 'string', probability }
}

describe('decide (ADR-0001)', () => {
  const opts = { filePath: '/repo/src/app.ts' }

  it('always reports rule hits and attaches the model probability', () => {
    const text = `const t = "${FAKE_GITHUB_PAT}"`
    const rules = scanRules(text, opts)
    const start = text.indexOf(FAKE_GITHUB_PAT)
    const out = decide(text, opts, rules, [cand(FAKE_GITHUB_PAT, start, 0.01)], meta)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ ruleId: 'github-pat', source: 'rule', probability: 0.01, severity: 'high' })
  })

  it('steps a rule hit down only when p < 0.05 and a context signal agrees', () => {
    const testOpts = { filePath: '/repo/test/app.test.ts' }
    const text = `const t = "${FAKE_GITHUB_PAT}"`
    const rules = scanRules(text, testOpts)
    const start = text.indexOf(FAKE_GITHUB_PAT)
    const baseline = rules[0].severity
    const low = decide(text, testOpts, rules, [cand(FAKE_GITHUB_PAT, start, 0.01)], meta)[0]
    expect(low.signals).toContain('stage2_low_probability')
    expect(low.severity).not.toBe(baseline)
    const sure = decide(text, testOpts, rules, [cand(FAKE_GITHUB_PAT, start, 0.2)], meta)[0]
    expect(sure.severity).toBe(baseline)
    expect(sure.signals).not.toContain('stage2_low_probability')
  })

  it('lets the model decide about a password in a URL, which has no format of its own', () => {
    const password = ['Sunset', '42', 'river'].join('')
    const text = `DATABASE_URL=postgres://app:${password}@db.acme.io/app`
    const rules = scanRules(text, opts)
    expect(rules.map((f) => f.ruleId)).toEqual(['generic-uri-credential'])
    const at = (p: number): unknown[] =>
      decide(text, opts, rules, [cand(password, text.indexOf(password), p)], meta).map((f) => [f.ruleId, f.severity, f.probability])
    expect(at(0.95)).toEqual([['generic-uri-credential', 'high', 0.95]])
    expect(at(0.6)).toEqual([['generic-uri-credential', 'medium', 0.6]])
    expect(at(0.4)).toEqual([['generic-uri-credential', 'low', 0.4]])
    const weak = (url: string, filePath = opts.filePath): number => {
      const pw = url.slice(url.indexOf(':', 11) + 1, url.lastIndexOf('@'))
      return decide(url, { filePath }, scanRules(url, { filePath }), [cand(pw, url.indexOf(`:${pw}@`) + 1, 0.01)], meta).length
    }
    expect(weak('postgres://app:acmeprod@prod-db.acme.io/app')).toBe(1)
    expect(weak('postgres://app:acmeprod@10.0.3.4/app')).toBe(1)
    for (const host of ['localhost:5432', 'db/app', '127.0.0.1', 'db.example.com', 'shop.test/']) expect(weak(`postgres://app:acmeprod@${host}`)).toBe(0)
    expect(weak('postgres://app:app@db.acme.io/app')).toBe(0)
    expect(weak('postgres://app:acmeprod@db.acme.io/app', '/repo/test/db.test.ts')).toBe(0)
    const userToken = FAKE_HIGH_ENTROPY_TOKEN
    const other = `https://${userToken}:x-oauth-basic@git.acme.io`
    const both = (user: number, pw: number): ScoredCandidate[] => [
      cand(userToken, 8, user),
      cand('x-oauth-basic', other.indexOf('x-oauth'), pw),
    ]
    const found = (user: number, pw: number): unknown[] =>
      decide(other, opts, scanRules(other, opts), both(user, pw), meta).map((f) => [f.source, f.probability])
    expect(found(0.2, 0.1)).toEqual([])
    expect(found(0.99, 0.1)).toEqual([['model', 0.99]])
    expect(found(0.99, 0.95)).toEqual([['rule', 0.95]])
    // Not scored, because it is longer than any candidate, such as the tokens of some package registries: the rule stands.
    const long = `https://aws:${FAKE_HIGH_ENTROPY_TOKEN.repeat(40)}@registry.acme.io/simple/`
    expect(decide(long, opts, scanRules(long, opts), [], meta)).toHaveLength(1)
    // Not scored, because the file had too many candidates: the rule stands.
    expect(decide(text, opts, rules, [], meta)).toHaveLength(1)
    const reference = 'DATABASE_URL=postgres://app:$DB_PASSWORD@db.acme.io/app'
    expect(decide(reference, opts, scanRules(reference, opts), [], meta)).toEqual([])
  })

  it('reports generic candidates only at or above the threshold, with severity from τ_high', () => {
    const text = `a = "${FAKE_HIGH_ENTROPY_TOKEN}"\nb = "${FAKE_HIGH_ENTROPY_TOKEN}x"\nc = "${FAKE_HIGH_ENTROPY_TOKEN}yy"`
    const s = (k: number): number => text.indexOf(FAKE_HIGH_ENTROPY_TOKEN, k)
    const scored = [
      cand(FAKE_HIGH_ENTROPY_TOKEN, s(0), 0.49),
      cand(FAKE_HIGH_ENTROPY_TOKEN + 'x', s(text.indexOf('b =')), 0.5),
      cand(FAKE_HIGH_ENTROPY_TOKEN + 'yy', s(text.indexOf('c =')), 0.95),
    ]
    const out = decide(text, opts, [], scored, meta)
    expect(out.map((f) => [f.severity, f.vendor, f.source])).toEqual([
      ['medium', MODEL_VENDOR, 'model'],
      ['high', MODEL_VENDOR, 'model'],
    ])
    expect(out[0].maskedPreview).not.toContain(FAKE_HIGH_ENTROPY_TOKEN.slice(2, 8))
  })

  it('keeps only the most probable of overlapping candidates and skips rule-covered spans', () => {
    const text = `x = "${FAKE_GITHUB_PAT}" + "${FAKE_HIGH_ENTROPY_TOKEN}"`
    const rules = scanRules(text, opts)
    const g = text.indexOf(FAKE_GITHUB_PAT)
    const h = text.indexOf(FAKE_HIGH_ENTROPY_TOKEN)
    const out = decide(
      text,
      opts,
      rules,
      [cand(FAKE_GITHUB_PAT, g, 0.99), cand(FAKE_HIGH_ENTROPY_TOKEN, h, 0.7), cand(FAKE_HIGH_ENTROPY_TOKEN.slice(0, 20), h, 0.8)],
      meta
    )
    expect(out.map((f) => f.source)).toEqual(['rule', 'model'])
    expect(out[1].probability).toBe(0.8)
  })
})

describe('scanWithStage2', () => {
  const opts = { filePath: '/repo/src/config.ts' }
  const text = `const token = "${FAKE_HIGH_ENTROPY_TOKEN}"\nconst id = "0123456789abcdef0123456789abcdef"\nconst gh = "${FAKE_GITHUB_PAT}"`

  it('falls back to the stage-1 pipeline without a model', async () => {
    expect(await scanWithStage2(text, opts, null)).toEqual(scan(text, opts))
  })

  it('scores every candidate once and applies calibration and thresholds', async () => {
    // raw 0.9 for the 31-char token (calibrated 0.92 -> high), 0.2 for the 32-char hex (0.24 -> dropped)
    const model = scorerFrom((len) => (len === FAKE_HIGH_ENTROPY_TOKEN.length ? 0.9 : 0.2))
    const out = await scanWithStage2(text, opts, model)
    expect(out.map((f) => [f.source, f.severity])).toEqual([
      ['model', 'high'],
      ['rule', 'high'],
    ])
    expect(out[0].probability).toBeCloseTo(0.92)
  })

  it('refuses a scorer that returns the wrong number of scores', async () => {
    const bad: Stage2Model = { meta, scorer: { scoreRaw: async () => new Float32Array(1) } }
    await expect(scanWithStage2(text, opts, bad)).rejects.toThrow(/scores for/)
  })

  it('returns nothing for text without candidates', async () => {
    expect(await scanWithStage2('let a = 1\n', opts, scorerFrom(() => 1))).toEqual([])
  })
})

it('meta helper is typed as Stage2Meta', () => {
  const m: Stage2Meta = meta
  expect(m.feature_names).toHaveLength(FEATURE_COUNT)
})

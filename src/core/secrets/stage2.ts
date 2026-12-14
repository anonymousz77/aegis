import { extractCandidates, type Candidate } from './candidates'
import { featurize, FEATURE_COUNT, FEATURE_NAMES, FEATURE_SCHEMA_VERSION } from './features'
import { isKnownExampleValue } from './contextFeatures'
import {
  applyContextualSignals,
  maskPreview,
  scan,
  scanRules,
  type Finding,
  type ScanOptions,
} from './pipeline'
import { isHarmlessUrlPassword, URL_PASSWORD_RULE, type Severity } from './rules'

/**
 * Stage-2 decision logic (ADR-0001), independent of any inference runtime:
 *
 *   - vendor-rule hits are always reported; the model only annotates them with
 *     a probability and may lower severity by one step when it is very sure
 *     the hit is benign (p < 0.05) *and* a context signal agrees;
 *   - a password inside a URL has no format of its own, so that rule only points
 *     at it and the model decides, as for every other candidate;
 *   - every other candidate is reported only if its calibrated probability is
 *     ≥ τ, as `high` when p ≥ τ_high and `medium` otherwise;
 *   - with the model switched off, the stage-1 entropy gate decides instead of it;
 *   - when the model should be there and is not, or the text is very large, only the
 *     vendor rules are used: the entropy gate would raise dozens of times more false alarms.
 */

export interface IsotonicTable {
  method: 'isotonic'
  x: number[]
  y: number[]
}

export interface Stage2Meta {
  schema_version: number
  feature_names: string[]
  input: string
  output: string
  calibration: IsotonicTable
  threshold: number
  threshold_high: number
  sha256: string
  bytes: number
}

/** Raw (uncalibrated) class-1 probabilities for `rows` feature vectors of `FEATURE_COUNT` floats each. */
export interface Stage2Scorer {
  scoreRaw(features: Float32Array, rows: number): Promise<Float32Array>
}

export interface Stage2Model {
  meta: Stage2Meta
  scorer: Stage2Scorer
}

export class Stage2MetaError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Stage2MetaError'
  }
}

/** Below this probability a rule hit with an agreeing context signal is stepped down (ADR-0001). */
export const RULE_DOWNGRADE_PROBABILITY = 0.05
const DOWNGRADE_SIGNALS = new Set(['is_test_file', 'identifier_hint', 'known_example_value', 'placeholder_password'])
export const MODEL_VENDOR = 'Credential of an unknown vendor'

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/**
 * Validates model metadata against the compiled feature schema. A model trained
 * on a different schema would see silently wrong inputs (ADR-0002), so any
 * mismatch is fatal.
 */
export function parseStage2Meta(json: unknown): Stage2Meta {
  if (typeof json !== 'object' || json === null) throw new Stage2MetaError('metadata is not an object')
  const m = json as Record<string, unknown>
  if (m.schema_version !== FEATURE_SCHEMA_VERSION) {
    throw new Stage2MetaError(`model expects feature schema ${String(m.schema_version)}, code has ${FEATURE_SCHEMA_VERSION}`)
  }
  const names = m.feature_names
  if (!Array.isArray(names) || names.length !== FEATURE_COUNT || names.some((n, i) => n !== FEATURE_NAMES[i])) {
    throw new Stage2MetaError('model feature names differ from the compiled feature schema')
  }
  const cal = m.calibration as Record<string, unknown> | undefined
  if (!cal || cal.method !== 'isotonic' || !Array.isArray(cal.x) || !Array.isArray(cal.y)) {
    throw new Stage2MetaError('missing isotonic calibration table')
  }
  const x = cal.x as unknown[]
  const y = cal.y as unknown[]
  if (x.length === 0 || x.length !== y.length || !x.every(isFiniteNumber) || !y.every(isFiniteNumber)) {
    throw new Stage2MetaError('calibration table must hold two equal-length, non-empty numeric arrays')
  }
  for (let i = 1; i < x.length; i++) {
    if ((x[i] as number) < (x[i - 1] as number) || (y[i] as number) < (y[i - 1] as number)) {
      throw new Stage2MetaError('calibration table must be non-decreasing')
    }
  }
  for (const key of ['threshold', 'threshold_high'] as const) {
    const v = m[key]
    if (!isFiniteNumber(v) || v < 0 || v > 1) throw new Stage2MetaError(`${key} must be a probability`)
  }
  if ((m.threshold_high as number) < (m.threshold as number)) throw new Stage2MetaError('threshold_high < threshold')
  if (typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256)) throw new Stage2MetaError('sha256 missing')
  if (typeof m.input !== 'string' || typeof m.output !== 'string') throw new Stage2MetaError('input/output names missing')
  return {
    schema_version: FEATURE_SCHEMA_VERSION,
    feature_names: names as string[],
    input: m.input,
    output: m.output,
    calibration: { method: 'isotonic', x: x as number[], y: y as number[] },
    threshold: m.threshold as number,
    threshold_high: m.threshold_high as number,
    sha256: m.sha256,
    bytes: isFiniteNumber(m.bytes) ? m.bytes : 0,
  }
}

/**
 * Isotonic calibration lookup with the same semantics as scikit-learn's
 * `IsotonicRegression(out_of_bounds="clip").predict`: linear interpolation
 * between thresholds, clipped to the end values outside the fitted range.
 */
export function calibrate(raw: number, table: Pick<IsotonicTable, 'x' | 'y'>): number {
  const { x, y } = table
  const n = x.length
  if (raw <= x[0]) return y[0]
  if (raw >= x[n - 1]) return y[n - 1]
  let lo = 0
  let hi = n - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (x[mid] <= raw) lo = mid
    else hi = mid
  }
  const span = x[hi] - x[lo]
  if (span === 0) return y[hi]
  return y[lo] + ((raw - x[lo]) / span) * (y[hi] - y[lo])
}

export interface ScoredCandidate extends Candidate {
  probability: number
}

/** Extracts, featurizes and scores the candidates of one file. `onDropped` receives how many were over the limit. */
export async function scoreCandidates(
  text: string,
  filePath: string,
  model: Stage2Model,
  onDropped?: (count: number) => void
): Promise<ScoredCandidate[]> {
  const candidates = extractCandidates(text, onDropped)
  if (candidates.length === 0) return []
  const vectors = featurize(text, filePath, candidates)
  const flat = new Float32Array(candidates.length * FEATURE_COUNT)
  vectors.forEach((v, i) => flat.set(v, i * FEATURE_COUNT))
  const raw = await model.scorer.scoreRaw(flat, candidates.length)
  if (raw.length !== candidates.length) {
    throw new Error(`stage-2 scorer returned ${raw.length} scores for ${candidates.length} candidates`)
  }
  return candidates.map((c, i) => ({ ...c, probability: calibrate(raw[i], model.meta.calibration) }))
}

const overlaps = (a0: number, a1: number, b0: number, b1: number): boolean => a0 < b1 && b0 < a1

/** A password in a URL on its way to a real server, and neither a word from a manual nor in a test. */
function mayBeWeakPassword(text: string, f: Finding): boolean {
  if (f.signals.includes('is_test_file') || f.signals.includes('known_example_value')) return false
  const value = text.slice(f.startOffset + 3, f.endOffset - 1)
  const colon = value.indexOf(':')
  return !isHarmlessUrlPassword(value.slice(0, colon), value.slice(colon + 1), text.slice(f.endOffset, f.endOffset + 260))
}

/** Pure ADR-0001 decision function over rule findings and scored candidates. */
export function decide(
  text: string,
  opts: ScanOptions,
  ruleFindings: readonly Finding[],
  scored: readonly ScoredCandidate[],
  meta: Pick<Stage2Meta, 'threshold' | 'threshold_high'>
): Finding[] {
  const out: Finding[] = []
  const unlikely: Finding[] = []

  for (const rf of ruleFindings) {
    // Of `://user:password@` only the password counts; a long user name is a candidate of its own.
    const from = rf.ruleId === URL_PASSWORD_RULE ? text.indexOf(':', rf.startOffset + 3) + 1 : rf.startOffset
    let p: number | undefined
    for (const c of scored) {
      if (overlaps(c.start, c.end, from, rf.endOffset)) p = Math.max(p ?? 0, c.probability)
    }
    const finding: Finding = { ...rf, signals: [...rf.signals], source: 'rule' }
    if (rf.ruleId === URL_PASSWORD_RULE) {
      // Not scored: a reference such as `$DB_PASSWORD`, or a file with too many candidates.
      if (p === undefined ? rf.signals.includes('placeholder_password') : p < meta.threshold) {
        // `Welcome1` looks like no credential and may be one all the same: listed, but below every warning.
        if (p !== undefined && mayBeWeakPassword(text, rf)) unlikely.push({ ...finding, severity: 'low', probability: p })
        continue
      }
      if (p !== undefined) {
        finding.probability = p
        if (!rf.signals.includes('known_example_value')) finding.severity = p >= meta.threshold_high ? 'high' : 'medium'
      }
    } else if (p !== undefined) {
      finding.probability = p
      // The severity stays with the rule and its context, which has lowered it already.
      if (p < RULE_DOWNGRADE_PROBABILITY && rf.signals.some((s) => DOWNGRADE_SIGNALS.has(s))) finding.signals.push('stage2_low_probability')
    }
    out.push(finding)
  }

  // Generic candidates: not inside a finding from above, above τ; keep the most probable of overlapping ones.
  // `https://<token>:x-oauth-basic@host` has its secret where the user name stands.
  const reported = [...out]
  const flagged = scored
    .filter((c) => c.probability >= meta.threshold)
    .filter((c) => !reported.some((f) => overlaps(c.start, c.end, f.startOffset, f.endOffset)))
    .sort((a, b) => b.probability - a.probability)
  const kept: ScoredCandidate[] = []
  for (const c of flagged) {
    if (!kept.some((k) => overlaps(c.start, c.end, k.start, k.end))) kept.push(c)
  }
  for (const c of kept) {
    const base: Severity = c.probability >= meta.threshold_high ? 'high' : 'medium'
    const { signals } = applyContextualSignals(text, opts, c.start, c.token, null, base)
    const severity: Severity = isKnownExampleValue(c.token, null) ? 'low' : base
    out.push({
      ruleId: null,
      vendor: MODEL_VENDOR,
      severity,
      startOffset: c.start,
      endOffset: c.end,
      maskedPreview: maskPreview(c.token),
      signals,
      source: 'model',
      probability: c.probability,
    })
  }
  for (const f of unlikely) if (!out.some((o) => overlaps(f.startOffset, f.endOffset, o.startOffset, o.endOffset))) out.push(f)
  return out.sort((a, b) => a.startOffset - b.startOffset)
}

/** What decides about values no vendor rule knows: the model, nothing (`'rules'`), or the entropy gate (`null`). */
export type Decider = Stage2Model | 'rules' | null

/** Vendor rules alone. Nothing is scored, so passwords in URLs are reported unless they are placeholders. */
export function scanRulesOnly(text: string, opts: ScanOptions): Finding[] {
  return decide(text, opts, scanRules(text, opts), [], { threshold: 1, threshold_high: 1 })
}

/** Full secret scan (ADR-0001). `onDropped` receives the number of candidates the model did not see. */
export async function scanWithStage2(
  text: string,
  opts: ScanOptions,
  decider: Decider,
  onDropped?: (count: number) => void
): Promise<Finding[]> {
  if (decider === null) return scan(text, opts)
  if (decider === 'rules') return scanRulesOnly(text, opts)
  const rules = scanRules(text, opts)
  const scored = await scoreCandidates(text, opts.filePath, decider, onDropped)
  return decide(text, opts, rules, scored, decider.meta)
}

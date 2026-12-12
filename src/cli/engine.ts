/**
 * Scan engine shared by every CLI command: detection (stage-1, or stage-2
 * when a model is loaded), then suppression in a fixed order — inline
 * `aegis-allow` markers, the allowlist, the baseline (ADR-0009).
 */
import { fingerprint, fingerprintRuleId, isFingerprintLine, type Baseline, type BaselineInput } from '../core/baseline'
import type { FindingSource } from '../core/secrets/pipeline'
import { SEVERITY_RANK, scan } from '../core/secrets/pipeline'
import type { Severity } from '../core/secrets/rules'
import { scanWithStage2, type Stage2Model } from '../core/secrets/stage2'
import { LineIndex, isInlineAllowed } from '../core/suppress'

export type FailOn = Severity | 'never'

export interface CliFinding {
  file: string
  line: number
  column: number
  endLine: number
  endColumn: number
  ruleId: string | null
  vendor: string
  severity: Severity
  maskedPreview: string
  /** ADR-0009 fingerprint under the baseline salt (or the run salt without a baseline). */
  fingerprint: string
  source?: FindingSource
  probability?: number
  commit?: string
}

export interface Suppressed {
  inline: number
  baseline: number
  allowlist: number
}

export interface TextScanResult {
  findings: CliFinding[]
  suppressed: Suppressed
}

export interface EngineOptions {
  /** Fingerprint salt used when there is no baseline. */
  salt: string
  baseline?: Baseline | null
  allowlist?: Baseline | null
  stage2?: Stage2Model | null
  /**
   * The active baseline and allowlist. They are scanned like any file; only
   * their own salt and fingerprint lines are ignored.
   */
  fingerprintFiles?: ReadonlySet<string>
  onStage2Error?: (err: unknown) => void
}

export interface ScanTextOptions {
  /** Keep only findings that touch one of these 1-based lines (staged and history scans). */
  lines?: ReadonlySet<number>
  commit?: string
  /** Receives raw values for `baseline create|update`; never part of the findings. */
  collect?: BaselineInput[]
}

export interface Engine {
  scanText(text: string, file: string, opts?: ScanTextOptions): Promise<TextScanResult>
}

export const emptySuppressed = (): Suppressed => ({ inline: 0, baseline: 0, allowlist: 0 })

export function addSuppressed(into: Suppressed, from: Suppressed): void {
  into.inline += from.inline
  into.baseline += from.baseline
  into.allowlist += from.allowlist
}

export function meetsThreshold(severity: Severity, failOn: FailOn): boolean {
  return failOn !== 'never' && SEVERITY_RANK[severity] >= SEVERITY_RANK[failOn]
}

/** A multi-line finding (a PEM block) counts as new when any of its lines is. */
function touches(lines: ReadonlySet<number>, first: number, last: number): boolean {
  for (let l = first; l <= last; l++) if (lines.has(l)) return true
  return false
}

export function createEngine(opts: EngineOptions): Engine {
  const salt = opts.baseline?.salt ?? opts.salt
  let stage2 = opts.stage2 ?? null

  return {
    async scanText(text, file, scanOpts = {}): Promise<TextScanResult> {
      let raw
      try {
        raw = await scanWithStage2(text, { filePath: file }, stage2)
      } catch (err) {
        // A model failure never loses findings: fall back to stage-1 for the rest of the run.
        opts.onStage2Error?.(err)
        stage2 = null
        raw = scan(text, { filePath: file })
      }
      const index = new LineIndex(text)
      const suppressed: Suppressed = { inline: 0, baseline: 0, allowlist: 0 }
      const findings: CliFinding[] = []
      for (const f of raw) {
        const start = index.position(f.startOffset)
        const end = index.position(f.endOffset)
        if (scanOpts.lines && !touches(scanOpts.lines, start.line, end.line)) continue
        if (opts.fingerprintFiles?.has(file) && isFingerprintLine(index.lineText(start.line))) continue
        const secret = text.slice(f.startOffset, f.endOffset)
        if (isInlineAllowed(text, f.startOffset, index)) {
          suppressed.inline++
          continue
        }
        if (opts.allowlist?.has(opts.allowlist.fingerprintOf({ ruleId: f.ruleId, secret }))) {
          suppressed.allowlist++
          continue
        }
        scanOpts.collect?.push({ ruleId: f.ruleId, secret, file, line: start.line })
        if (opts.baseline?.has(opts.baseline.fingerprintOf({ ruleId: f.ruleId, secret }))) {
          suppressed.baseline++
          continue
        }
        const out: CliFinding = {
          file,
          line: start.line,
          column: start.column,
          endLine: end.line,
          endColumn: end.column,
          ruleId: f.ruleId,
          vendor: f.vendor,
          severity: f.severity,
          maskedPreview: f.maskedPreview,
          fingerprint: fingerprint(salt, fingerprintRuleId(f), secret),
        }
        if (f.source) out.source = f.source
        if (f.probability !== undefined) out.probability = f.probability
        if (scanOpts.commit) out.commit = scanOpts.commit
        findings.push(out)
      }
      return { findings, suppressed }
    },
  }
}

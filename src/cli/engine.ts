/**
 * Scan engine shared by every CLI command: detection, then suppression in a
 * fixed order — inline `aegis-allow` markers, the allowlist, the baseline (ADR-0009).
 */
import { fingerprint, fingerprintRuleId, isFingerprintLine, type Baseline, type BaselineInput } from '../core/baseline'
import type { FindingSource } from '../core/secrets/pipeline'
import { SEVERITY_RANK } from '../core/secrets/pipeline'
import type { Severity } from '../core/secrets/rules'
import { secretPart, SHORT_SECRET } from '../core/secrets/pipeline'
import { scanRulesOnly, scanWithStage2, type Decider } from '../core/secrets/stage2'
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
  /** Without a baseline the salt follows from the address of the repository; a short password could be tried out from the fingerprint. */
  guessable?: true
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
  /** Candidates over the limit per file, which the model did not see. */
  notScored: number
  /** The model could not be used, so only the vendor rules looked at this text. */
  withoutModel: boolean
}

/** The model cannot be used. The scan stops: without it, its result would mean something else. */
export class ModelError extends Error {
  constructor(reason: string) {
    super(`the stage-2 model cannot be used: ${reason}. Reinstall Aegis, or add --no-stage2 to decide without the model`)
    this.name = 'ModelError'
  }
}

export interface EngineOptions {
  /** Fingerprint salt used when there is no baseline. */
  salt: string
  baseline?: Baseline | null
  allowlist?: Baseline | null
  /** What decides about values no vendor rule knows; the entropy gate by default. */
  stage2?: Decider
  /** Receives a failure to score a text, which then gets the vendor rules only. Without it the scan stops. */
  onModelFailure?: (err: Error) => void
  /**
   * The active baseline and allowlist. They are scanned like any file; only
   * their own salt and fingerprint lines are ignored.
   */
  fingerprintFiles?: ReadonlySet<string>
}

export interface ScanTextOptions {
  /** Keep only findings that touch one of these 1-based lines (staged and history scans). */
  lines?: ReadonlySet<number>
  commit?: string
  /** For very large texts. */
  rulesOnly?: boolean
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
  const decider = opts.stage2 ?? null

  return {
    async scanText(text, file, scanOpts = {}): Promise<TextScanResult> {
      let notScored = 0
      let withoutModel = !scanOpts.rulesOnly && decider === 'rules'
      const raw = await scanWithStage2(text, { filePath: file }, scanOpts.rulesOnly ? 'rules' : decider, (n) => (notScored = n)).catch(
        (err: unknown) => {
          if (!opts.onModelFailure) throw new ModelError(`scoring ${file} failed (${(err as Error).message})`)
          opts.onModelFailure(err as Error)
          withoutModel = true
          return scanRulesOnly(text, { filePath: file })
        }
      )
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
        if (opts.allowlist?.covers({ ruleId: f.ruleId, secret })) {
          suppressed.allowlist++
          continue
        }
        scanOpts.collect?.push({ ruleId: f.ruleId, secret, file, line: start.line })
        if (opts.baseline?.covers({ ruleId: f.ruleId, secret })) {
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
        if (!opts.baseline && secretPart(f.ruleId, secret).length < SHORT_SECRET) out.guessable = true
        if (f.source) out.source = f.source
        if (f.probability !== undefined) out.probability = f.probability
        if (scanOpts.commit) out.commit = scanOpts.commit
        findings.push(out)
      }
      return { findings, suppressed, notScored, withoutModel }
    },
  }
}

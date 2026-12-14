import { SECRET_RULES, type Severity, URL_PASSWORD_RULE, isInterpolated, isPlaceholderPassword } from './rules'
import { extractCandidateTokens, isHighEntropy, classifyCharset, shannonEntropy, type Charset } from './entropy'
import {
  isTestFilePath,
  isCommentLine,
  identifierHint,
  isKnownExampleValue,
  containsDowngradeKeyword,
} from './contextFeatures'

export interface Finding {
  ruleId: string | null
  vendor: string
  severity: Severity
  startOffset: number
  endOffset: number
  maskedPreview: string
  entropyBits?: number
  entropyBucket?: string
  signals: string[]
  /** Which decision produced the finding: a vendor rule, the stage-2 model, or the stage-1 entropy gate. */
  source?: FindingSource
  /** Calibrated stage-2 probability that the span is a credential (when stage-2 ran). */
  probability?: number
}

export type FindingSource = 'rule' | 'model' | 'entropy'

export interface ScanOptions {
  filePath: string
}

export const SEVERITY_RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2 }

export function stepDown(severity: Severity): Severity {
  if (severity === 'high') return 'medium'
  return 'low'
}

/** Shorter values are passwords, and four known characters and the length would be half of one. */
export const SHORT_SECRET = 16

export function maskPreview(token: string): string {
  if (token.length < SHORT_SECRET) return '•'.repeat(8)
  return token.slice(0, 2) + '•'.repeat(token.length - 4) + token.slice(-2)
}

/** Of `://user:password@` only the password is secret; its length decides what may be shown. */
export function secretPart(ruleId: string | null, value: string): string {
  return ruleId === URL_PASSWORD_RULE ? value.slice(value.indexOf(':', 3) + 1, -1) : value
}

function entropyBucketLabel(bits: number, charset: Charset): string {
  const max = charset === 'hex' ? 4.0 : 6.0
  const ratio = bits / max
  if (ratio >= 0.9) return 'very-high'
  if (ratio >= 0.75) return 'high'
  if (ratio >= 0.6) return 'moderate'
  return 'low'
}

/** Farther than this from the start of its line, a value stands in generated text, not in a comment. */
const COMMENT_REACH = 2000

function inCommentLine(text: string, offset: number): boolean {
  const before = text.slice(Math.max(0, offset - COMMENT_REACH), offset)
  const lineStart = before.lastIndexOf('\n') + 1
  if (lineStart === 0 && offset > COMMENT_REACH) return false
  return isCommentLine(before.slice(lineStart) + text.slice(offset, offset + 1))
}

/** Applies the shared identifier/test-file/comment signals to a base severity. */
export function applyContextualSignals(
  text: string,
  opts: ScanOptions,
  start: number,
  token: string,
  ruleId: string | null,
  baseSeverity: Severity
): { severity: Severity; signals: string[] } {
  const signals: string[] = []
  let severity = baseSeverity

  if (isKnownExampleValue(token, ruleId)) {
    severity = 'low'
    signals.push('known_example_value')
  } else {
    const identifier = identifierHint(text, start)
    if (identifier && containsDowngradeKeyword(identifier)) {
      severity = stepDown(severity)
      signals.push('identifier_hint')
    }
    if (isTestFilePath(opts.filePath)) {
      severity = stepDown(severity)
      signals.push('is_test_file')
    }
  }

  if (inCommentLine(text, start)) {
    signals.push('is_comment')
  }

  return { severity, signals }
}

/** Vendor-rule findings only (authoritative in both the stage-1 and stage-2 paths, ADR-0001). */
export function scanRules(text: string, opts: ScanOptions): Finding[] {
  const findings: Finding[] = []

  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = rule.regex.exec(text))) {
      if (rule.id === URL_PASSWORD_RULE && isInterpolated(match[2])) continue // a template, no value
      const token = match[0]
      const start = match.index
      const end = start + token.length

      const { severity: contextSeverity, signals } = applyContextualSignals(
        text,
        opts,
        start,
        token,
        rule.id,
        rule.baseSeverity
      )

      let severity = contextSeverity
      // A vendor's format in a test is still worth a warning, and the editor hides what is low.
      if (severity === 'low' && rule.baseSeverity === 'high' && !signals.includes('known_example_value')) severity = 'medium'
      if (rule.id === URL_PASSWORD_RULE) {
        const password = match[2]
        if (password && isPlaceholderPassword(password) && !signals.includes('known_example_value')) {
          severity = 'low'
          signals.push('placeholder_password')
        }
      }

      findings.push({
        ruleId: rule.id,
        vendor: rule.vendor,
        severity,
        startOffset: start,
        endOffset: end,
        maskedPreview: maskPreview(secretPart(rule.id, token)),
        signals,
        source: 'rule',
      })
    }
  }
  return findings
}

/** What the editor calls a finding. `vendor` alone is a label for lists and reports. */
export function headline(finding: Finding): string {
  if (finding.ruleId !== null) return `Possible ${finding.vendor}`
  const label = finding.vendor.charAt(0).toLowerCase() + finding.vendor.slice(1)
  return finding.source === 'model' ? `Possible ${label}` : `Possible credential: ${label}`
}

/**
 * Stage-1 only: vendor rules plus the entropy gate for everything else. Used
 * when the user switches the model off (ADR-0001).
 */
export function scan(text: string, opts: ScanOptions): Finding[] {
  const findings = scanRules(text, opts)
  // One mark per character, so that the cost of a check does not grow with the number of findings.
  const covered = new Uint8Array(text.length)
  for (const f of findings) covered.fill(1, f.startOffset, f.endOffset)

  for (const candidate of extractCandidateTokens(text)) {
    if (!isHighEntropy(candidate.token) || covered.subarray(candidate.start, candidate.end).includes(1)) continue

    const charset = classifyCharset(candidate.token)
    const bits = shannonEntropy(candidate.token)
    const baseSeverity: Severity = charset === 'hex' ? 'low' : 'medium'

    const { severity, signals } = applyContextualSignals(text, opts, candidate.start, candidate.token, null, baseSeverity)

    findings.push({
      ruleId: null,
      vendor: `Random-looking ${charset} string`,
      severity,
      startOffset: candidate.start,
      endOffset: candidate.end,
      maskedPreview: maskPreview(candidate.token),
      entropyBits: bits,
      entropyBucket: entropyBucketLabel(bits, charset),
      signals,
      source: 'entropy',
    })

    covered.fill(1, candidate.start, candidate.end)
  }

  return findings.sort((a, b) => a.startOffset - b.startOffset)
}

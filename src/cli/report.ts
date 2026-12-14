/** Output formats for `aegis scan`: human text, JSON and SARIF 2.1.0. */
import { describeCoverage, type Coverage } from '../core/coverage'
import { GENERIC_RULE_ID, toSarif } from '../core/sarif'
import type { Severity } from '../core/secrets/rules'
import type { CliFinding, Suppressed } from './engine'

export type OutputFormat = 'text' | 'json' | 'sarif'
export type Stage2Status = 'native' | 'wasm' | 'off'

export interface ReportData {
  toolVersion: string
  findings: CliFinding[]
  stats: {
    files: number
    durationMs: number
    stage2: Stage2Status
    suppressed: Suppressed
    commits?: number
    coverage: Coverage
    /** Over the first a file is checked with the vendor rules only, over the second not at all. */
    limits: { full: number; max: number }
  }
}

const SEVERITIES: Severity[] = ['high', 'medium', 'low']
const COLORS: Record<Severity, string> = { high: '\u001b[31m', medium: '\u001b[33m', low: '\u001b[36m' }
const RESET = '\u001b[0m'
const DIM = '\u001b[2m'

export function sortFindings(findings: readonly CliFinding[]): CliFinding[] {
  return [...findings].sort(
    (a, b) =>
      (a.commit ?? '').localeCompare(b.commit ?? '') || cmp(a.file, b.file) || a.line - b.line || a.column - b.column
  )
}

export function formatReport(data: ReportData, format: OutputFormat, opts: { color?: boolean } = {}): string {
  const findings = sortFindings(data.findings)
  // A report leaves the machine, so it carries no fingerprint that a short password could be guessed from.
  const published = findings.map(({ guessable, fingerprint, ...rest }) => (guessable ? rest : { ...rest, fingerprint }))
  if (format === 'json') {
    const doc = {
      tool: { name: 'aegis', version: data.toolVersion },
      stats: { ...data.stats, findings: findings.length },
      findings: published,
    }
    return JSON.stringify(doc, null, 2) + '\n'
  }
  if (format === 'sarif') {
    const results = published.map(({ line, column, ...rest }) => ({ ...rest, startLine: line, startColumn: column }))
    return JSON.stringify(toSarif(results, { toolVersion: data.toolVersion, notes: describeCoverage(data.stats.coverage, data.stats.limits) }), null, 2) + '\n'
  }
  return formatText(findings, data, opts.color ?? false)
}

function formatText(findings: CliFinding[], data: ReportData, color: boolean): string {
  const paint = (s: string, code: string): string => (color ? `${code}${s}${RESET}` : s)
  const lines = findings.map((f) => {
    const where = `${f.commit ? `${safe(f.commit.slice(0, 8))} ` : ''}${safe(f.file)}:${f.line}:${f.column}`
    const sev = paint(f.severity.padEnd(6), COLORS[f.severity])
    const tags = [safe(f.ruleId ?? GENERIC_RULE_ID)]
    if (f.probability !== undefined) tags.push(`p=${f.probability.toFixed(2)}`)
    return `${where}  ${sev}  ${safe(f.vendor)}  ${safe(f.maskedPreview)}  ${paint(`[${tags.join(', ')}]`, DIM)}`
  })
  const { stats } = data
  const s = stats.suppressed
  const suppressedTotal = s.inline + s.baseline + s.allowlist
  const scope = stats.commits !== undefined ? `${stats.commits} ${stats.commits === 1 ? 'commit' : 'commits'} of the current branch` : `${stats.files} files`
  const tail = [
    `${suppressedTotal} suppressed (${s.inline} inline, ${s.baseline} baseline, ${s.allowlist} allowlist)`,
    ...describeCoverage(stats.coverage, stats.limits),
    `${(stats.durationMs / 1000).toFixed(2)} s`,
    `stage-2 ${stats.stage2}`,
  ].join(' · ')
  if (findings.length === 0) return `No secrets found in ${scope} · ${tail}\n`
  const counts = SEVERITIES.map((sev) => `${findings.filter((f) => f.severity === sev).length} ${sev}`).join(', ')
  const noun = findings.length === 1 ? 'finding' : 'findings'
  lines.push(`${findings.length} ${noun} (${counts}) in ${scope} · ${tail}`)
  return lines.join('\n') + '\n'
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * File paths and previews come from the scanned repository; C0/C1 control
 * characters (ESC, CR, LF, BEL, …) would let them rewrite the terminal or forge
 * CI log lines, so they are shown as `\xNN` escapes.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g
export function safe(s: string): string {
  return s.replace(CONTROL, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
}

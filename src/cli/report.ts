/** Output formats for `aegis scan`: human text, JSON and SARIF 2.1.0. */
import { toSarif } from '../core/sarif'
import { GENERIC_RULE_ID } from '../core/sarif'
import type { Severity } from '../core/secrets/rules'
import type { CliFinding, Suppressed } from './engine'

export type OutputFormat = 'text' | 'json' | 'sarif'
export type Stage2Status = 'native' | 'wasm' | 'off'

export interface ReportData {
  toolVersion: string
  findings: CliFinding[]
  stats: { files: number; durationMs: number; stage2: Stage2Status; suppressed: Suppressed; commits?: number }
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
  if (format === 'json') {
    const doc = {
      tool: { name: 'aegis', version: data.toolVersion },
      stats: { ...data.stats, findings: findings.length },
      findings,
    }
    return JSON.stringify(doc, null, 2) + '\n'
  }
  if (format === 'sarif') {
    return JSON.stringify(toSarif(findings, { toolVersion: data.toolVersion }), null, 2) + '\n'
  }
  return formatText(findings, data, opts.color ?? false)
}

function formatText(findings: CliFinding[], data: ReportData, color: boolean): string {
  const paint = (s: string, code: string): string => (color ? `${code}${s}${RESET}` : s)
  const lines = findings.map((f) => {
    const where = `${f.commit ? `${f.commit.slice(0, 8)} ` : ''}${f.file}:${f.line}:${f.column}`
    const sev = paint(f.severity.padEnd(6), COLORS[f.severity])
    const tags = [f.ruleId ?? GENERIC_RULE_ID]
    if (f.probability !== undefined) tags.push(`p=${f.probability.toFixed(2)}`)
    return `${where}  ${sev}  ${f.vendor}  ${f.maskedPreview}  ${paint(`[${tags.join(', ')}]`, DIM)}`
  })
  const { stats } = data
  const s = stats.suppressed
  const suppressedTotal = s.inline + s.baseline + s.allowlist
  const scope = stats.commits !== undefined ? `${stats.commits} commits` : `${stats.files} files`
  const tail = [
    `${suppressedTotal} suppressed (${s.inline} inline, ${s.baseline} baseline, ${s.allowlist} allowlist)`,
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

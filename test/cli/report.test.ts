import { describe, expect, it } from 'vitest'
import type { CliFinding } from '../../src/cli/engine'
import { formatReport, type ReportData } from '../../src/cli/report'
import { fullCoverage } from '../../src/core/coverage'

const finding = (over: Partial<CliFinding> = {}): CliFinding => ({
  file: 'src/app.ts',
  line: 2,
  column: 16,
  endLine: 2,
  endColumn: 56,
  ruleId: 'github-pat',
  vendor: 'GitHub Personal Access Token',
  severity: 'high',
  maskedPreview: 'gh••••A5',
  fingerprint: 'f'.repeat(64),
  ...over,
})

const data = (findings: CliFinding[]): ReportData => ({
  toolVersion: '0.3.0',
  findings,
  stats: { files: 12, durationMs: 420, stage2: 'off', coverage: fullCoverage(), limits: { full: 1048576, max: 16777216 }, suppressed: { inline: 1, baseline: 2, allowlist: 0 } },
})

describe('formatReport', () => {
  it('text: one line per finding, sorted by file and line, with a summary', () => {
    const out = formatReport(
      data([
        finding({ file: 'z.ts', line: 1, severity: 'low', ruleId: null, vendor: 'Credential of an unknown vendor', probability: 0.91 }),
        finding(),
      ]),
      'text',
      { color: false }
    )
    const lines = out.trimEnd().split('\n')
    expect(lines[0]).toBe('src/app.ts:2:16  high    GitHub Personal Access Token  gh••••A5  [github-pat]')
    expect(lines[1]).toBe('z.ts:1:16  low     Credential of an unknown vendor  gh••••A5  [generic, p=0.91]')
    expect(lines.at(-1)).toBe('2 findings (1 high, 0 medium, 1 low) in 12 files · 3 suppressed (1 inline, 2 baseline, 0 allowlist) · 0.42 s · stage-2 off')
  })

  it('text: says so when nothing was found, and colours severities only when asked', () => {
    expect(formatReport(data([]), 'text', { color: false })).toContain('No secrets found in 12 files')
    expect(formatReport(data([finding()]), 'text', { color: true })).toContain('\u001b[31mhigh')
  })

  it('states in every format what was not looked at', () => {
    const d = data([])
    d.stats.coverage = { binary: 1, tooLarge: 2, leftOut: 3, unreadable: 0, rulesOnly: 1, notScored: 40, withoutModel: 0 }
    const notes = ['1 binary file skipped', '2 files over 16 MB NOT scanned', '3 ignored or linked paths left out', '1 file over 1 MB checked with the vendor rules only', '40 values over the limit per file not scored']
    expect(formatReport(d, 'text')).toContain(notes.join(' · '))
    expect(JSON.parse(formatReport(d, 'json')).stats.coverage).toEqual(d.stats.coverage)
    const { invocations } = JSON.parse(formatReport(d, 'sarif')).runs[0]
    expect(invocations[0].toolExecutionNotifications.map((n: { message: { text: string } }) => n.message.text)).toEqual(notes)
  })

  it('keeps the fingerprint of a short password out of files that may be passed on', () => {
    const d = data([finding({ guessable: true }), finding({ file: 'z.ts' })])
    const json = JSON.parse(formatReport(d, 'json')).findings
    expect(json.map((f: CliFinding) => f.fingerprint)).toEqual([undefined, 'f'.repeat(64)])
    expect(json[0]).not.toHaveProperty('guessable')
    const { results } = JSON.parse(formatReport(d, 'sarif')).runs[0]
    expect(results.map((r: object) => 'partialFingerprints' in r)).toEqual([false, true])
  })

  it('text: prints the commit for history findings', () => {
    const out = formatReport(data([finding({ commit: 'abcdef1234567890abcdef1234567890abcdef12' })]), 'text', { color: false })
    expect(out).toContain('abcdef12 src/app.ts:2:16')
  })

  it('json: machine-readable findings and stats', () => {
    const parsed = JSON.parse(formatReport(data([finding()]), 'json'))
    expect(parsed.tool).toEqual({ name: 'aegis', version: '0.3.0' })
    expect(parsed.stats).toMatchObject({ files: 12, findings: 1 })
    expect(parsed.findings[0]).toMatchObject({ file: 'src/app.ts', line: 2, ruleId: 'github-pat' })
  })

  it('sarif: a valid-looking 2.1.0 log with one result per finding', () => {
    const parsed = JSON.parse(formatReport(data([finding(), finding({ line: 9 })]), 'sarif'))
    expect(parsed.version).toBe('2.1.0')
    expect(parsed.runs[0].results).toHaveLength(2)
    expect(parsed.runs[0].tool.driver.semanticVersion).toBe('0.3.0')
  })

  it('text: escapes control characters from repository-controlled fields', () => {
    const evil = 'src/\u001b[2J\u001b]8;;http://x\u0007a\r\nfake.ts'
    const out = formatReport(data([finding({ file: evil })]), 'text', { color: false })
    // eslint-disable-next-line no-control-regex
    expect(out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/)
    expect(out.split('\n')).toHaveLength(3) // one finding line, the summary, the final newline
    expect(out).toContain('src/\\x1b[2J')
  })
})

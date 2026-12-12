import { describe, expect, it } from 'vitest'
import { buildBaseline, fingerprint, type BaselineInput } from '../../src/core/baseline'
import { createEngine, meetsThreshold } from '../../src/cli/engine'

// Assembled from parts so no scanner (or push protection) sees a literal token.
const PAT = ['ghp', '_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5'].join('')
const AWS = ['AKIA', 'J7QXRV5MZ2KD6WLC'].join('')
const SALT = '5'.repeat(64)

const source = `const a = 1\nconst token = "${PAT}"\nconst key = "${AWS}" // aegis-allow: fixture\n`

describe('scan engine', () => {
  it('reports rule findings with 1-based positions and masked previews only', async () => {
    const engine = createEngine({ salt: SALT })
    const { findings, suppressed } = await engine.scanText(source, 'src/app.ts')
    expect(findings).toHaveLength(1)
    const [f] = findings
    expect(f).toMatchObject({ file: 'src/app.ts', line: 2, column: 16, endLine: 2, endColumn: 56, ruleId: 'github-pat' })
    expect(f.fingerprint).toBe(fingerprint(SALT, 'github-pat', PAT))
    expect(JSON.stringify(findings)).not.toContain(PAT)
    expect(suppressed).toEqual({ inline: 1, baseline: 0, allowlist: 0 })
  })

  it('suppresses baselined findings by fingerprint, whatever line they move to', async () => {
    const baseline = buildBaseline([{ ruleId: 'github-pat', secret: PAT, file: 'src/app.ts', line: 99 }], { salt: SALT })
    const engine = createEngine({ salt: SALT, baseline })
    const moved = `\n\n\n${source}`
    const { findings, suppressed } = await engine.scanText(moved, 'src/app.ts')
    expect(findings).toEqual([])
    expect(suppressed.baseline).toBe(1)
  })

  it('suppresses allowlisted values under the allowlist salt', async () => {
    const allowlist = buildBaseline([{ ruleId: 'github-pat', secret: PAT, file: '', line: 1 }], { salt: 'a'.repeat(64) })
    const engine = createEngine({ salt: SALT, allowlist })
    const { findings, suppressed } = await engine.scanText(source, 'x.ts')
    expect(findings).toEqual([])
    expect(suppressed.allowlist).toBe(1)
  })

  it('uses the baseline salt for fingerprints so SARIF and baseline agree', async () => {
    const baseline = buildBaseline([], { salt: 'b'.repeat(64) })
    const engine = createEngine({ salt: SALT, baseline })
    const { findings } = await engine.scanText(source, 'src/app.ts')
    expect(findings[0].fingerprint).toBe(fingerprint('b'.repeat(64), 'github-pat', PAT))
  })

  it('keeps only findings that start on the requested lines (staged / history scans)', async () => {
    const engine = createEngine({ salt: SALT })
    expect((await engine.scanText(source, 'a.ts', { lines: new Set([1, 3]) })).findings).toEqual([])
    expect((await engine.scanText(source, 'a.ts', { lines: new Set([2]) })).findings).toHaveLength(1)
  })

  it('tags history findings with their commit', async () => {
    const engine = createEngine({ salt: SALT })
    const { findings } = await engine.scanText(source, 'a.ts', { commit: 'c'.repeat(40) })
    expect(findings[0].commit).toBe('c'.repeat(40))
  })

  it('hands raw values to a collector for baseline creation without putting them in findings', async () => {
    const engine = createEngine({ salt: SALT })
    const collected: BaselineInput[] = []
    const { findings } = await engine.scanText(source, 'src/app.ts', { collect: collected })
    expect(collected).toEqual([{ ruleId: 'github-pat', secret: PAT, file: 'src/app.ts', line: 2 }])
    expect(JSON.stringify(findings)).not.toContain(PAT)
  })

  it('falls back to stage-1 when the stage-2 model throws', async () => {
    const broken = {
      meta: {} as never,
      scorer: { scoreRaw: async (): Promise<Float32Array> => Promise.reject(new Error('boom')) },
    }
    const errors: string[] = []
    const engine = createEngine({ salt: SALT, stage2: broken, onStage2Error: (e) => errors.push(String(e)) })
    const { findings } = await engine.scanText(source, 'src/app.ts')
    expect(findings.map((f) => f.ruleId)).toEqual(['github-pat'])
    expect(errors).toHaveLength(1)
  })
})

describe('meetsThreshold', () => {
  it('compares severities and never fails for "never"', () => {
    expect(meetsThreshold('high', 'medium')).toBe(true)
    expect(meetsThreshold('low', 'medium')).toBe(false)
    expect(meetsThreshold('medium', 'medium')).toBe(true)
    expect(meetsThreshold('high', 'never')).toBe(false)
  })
})

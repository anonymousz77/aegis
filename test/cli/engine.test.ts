import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { buildBaseline, fingerprint, type BaselineInput } from '../../src/core/baseline'
import { createEngine, meetsThreshold, ModelError } from '../../src/cli/engine'
import { MAX_CANDIDATES_PER_FILE } from '../../src/core/secrets/candidates'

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

  it('judges a password in a URL by its own length, not by that of the match', async () => {
    const engine = createEngine({ salt: SALT })
    const short = (await engine.scanText(`db = "postgres://postgres:${['q7', 'zk4p'].join('')}@db.internal/app"\n`, 'a.ts')).findings
    expect(short.map((f) => [f.ruleId, f.guessable, f.maskedPreview])).toEqual([['generic-uri-credential', true, '•'.repeat(8)]])
    const long = (await engine.scanText(`db = "postgres://postgres:${['q7zk4pw9', 'x2mv8rt3'].join('')}@db.internal/app"\n`, 'a.ts')).findings
    expect(long.map((f) => [f.guessable, f.maskedPreview])).toEqual([[undefined, `q7${'•'.repeat(12)}t3`]])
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

  it('stops when the stage-2 model throws: its result would mean something else', async () => {
    const broken = {
      meta: {} as never,
      scorer: { scoreRaw: async (): Promise<Float32Array> => Promise.reject(new Error('boom')) },
    }
    const engine = createEngine({ salt: SALT, stage2: broken })
    const failure = engine.scanText(source, 'src/app.ts')
    await expect(failure).rejects.toThrow(ModelError)
    await expect(failure).rejects.toThrow(/boom.*--no-stage2/)
  })

  it('checks a very large text with the vendor rules only', async () => {
    const broken = {
      meta: {} as never,
      scorer: { scoreRaw: async (): Promise<Float32Array> => Promise.reject(new Error('boom')) },
    }
    const engine = createEngine({ salt: SALT, stage2: broken })
    const { findings } = await engine.scanText(source, 'src/app.ts', { rulesOnly: true })
    expect(findings.map((f) => f.ruleId)).toEqual(['github-pat'])
  })

  it('tells how many values were over the limit per file', async () => {
    const quiet = {
      meta: { calibration: { x: [0, 1], y: [0, 1] }, threshold: 0.5, threshold_high: 0.9 } as never,
      scorer: { scoreRaw: async (_: Float32Array, rows: number): Promise<Float32Array> => new Float32Array(rows) },
    }
    const engine = createEngine({ salt: SALT, stage2: quiet })
    const many = Array.from({ length: MAX_CANDIDATES_PER_FILE + 7 }, (_, i) => `x = "${createHash('sha256').update(String(i)).digest('base64url')}"`)
    expect((await engine.scanText(many.join('\n'), 'data.ts')).notScored).toBe(7)
    expect((await engine.scanText(source, 'src/app.ts')).notScored).toBe(0)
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

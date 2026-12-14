import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { FEATURE_NAMES, FEATURE_SCHEMA_VERSION } from '../../src/core/secrets/features'
import { buildModelSha256, Stage2Service, type Stage2State } from '../../src/extension/stage2Service'
import { sha256 } from '../../src/runtime/stage2Loader'

const tiny = new Uint8Array(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'stage2', 'tiny.onnx')))

type LogFn = (msg: string, err?: unknown) => void
function logger(): { info: Mock<LogFn>; warn: Mock<LogFn>; error: Mock<LogFn> } {
  return { info: vi.fn<LogFn>(), warn: vi.fn<LogFn>(), error: vi.fn<LogFn>() }
}

describe('Stage2Service', () => {
  let dir: string
  beforeEach(() => {
    fs.mkdirSync(path.join(process.cwd(), '.vitest-tmp'), { recursive: true })
    dir = fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'svc-'))
    fs.writeFileSync(path.join(dir, 'stage2.onnx'), tiny)
    fs.writeFileSync(
      path.join(dir, 'stage2.meta.json'),
      JSON.stringify({
        schema_version: FEATURE_SCHEMA_VERSION,
        feature_names: FEATURE_NAMES,
        input: 'input',
        output: 'probabilities',
        calibration: { method: 'isotonic', x: [0, 1], y: [0, 1] },
        threshold: 0.5,
        threshold_high: 0.9,
        sha256: sha256(tiny),
        bytes: tiny.length,
      })
    )
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('has no compiled model hash under unit tests', () => {
    expect(buildModelSha256()).toBeNull()
  })

  it('loads lazily once, shares the instance and reports the backend', async () => {
    const log = logger()
    const svc = new Stage2Service({ modelDir: dir, expectedSha256: sha256(tiny) }, log, () => true)
    const states: Stage2State[] = []
    svc.onDidChangeState((s) => states.push(s))
    expect(svc.state.kind).toBe('loading')
    const [a, b] = await Promise.all([svc.model(), svc.model()])
    expect(a).not.toBeNull()
    expect(a).toBe(b)
    expect(svc.state).toEqual({ kind: 'ready', backend: 'native' })
    expect(states).toEqual([{ kind: 'ready', backend: 'native' }])
    expect(log.info).toHaveBeenCalledOnce()
    await svc.dispose()
  })

  it('leaves only the vendor rules and reports failure when the model cannot be verified', async () => {
    const log = logger()
    const svc = new Stage2Service({ modelDir: dir, expectedSha256: 'f'.repeat(64) }, log, () => true)
    expect(await svc.model()).toBe('rules')
    expect(svc.state.kind).toBe('failed')
    expect(log.error.mock.calls[0][0]).toMatch(/using the vendor rules only/)
  })

  it('refuses to load any model when the build was made without one', async () => {
    const svc = new Stage2Service({ modelDir: dir }, logger(), () => true)
    expect(await svc.model()).toBe('rules')
    expect(svc.state).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/made without a stage-2 model/) })
  })

  it('is disabled by the setting without touching the model', async () => {
    let enabled = false
    const svc = new Stage2Service({ modelDir: path.join(dir, 'missing'), expectedSha256: null }, logger(), () => enabled)
    expect(await svc.model()).toBeNull()
    expect(svc.state).toEqual({ kind: 'disabled' })
    const seen: Stage2State[] = []
    svc.onDidChangeState((s) => seen.push(s))
    enabled = true
    svc.refresh()
    expect(seen).toEqual([{ kind: 'loading' }])
  })
})

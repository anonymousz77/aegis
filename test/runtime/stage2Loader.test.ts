import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { FEATURE_COUNT, FEATURE_NAMES, FEATURE_SCHEMA_VERSION } from '../../src/core/secrets/features'
import {
  defaultLoadModule,
  loadStage2,
  readVerifiedModel,
  scorerFromSession,
  sha256,
  Stage2LoadError,
  type OrtBackend,
  type OrtModule,
  type OrtSession,
} from '../../src/runtime/stage2Loader'

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'stage2')
const tiny = new Uint8Array(fs.readFileSync(path.join(FIXTURES, 'tiny.onnx')))
const expected = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'tiny.expected.json'), 'utf8')) as {
  sha256: string
  probe_x: number[][]
  probe_raw: number[]
}

function writeModel(dir: string, bytes: Uint8Array, metaOver: Record<string, unknown> = {}): void {
  fs.writeFileSync(path.join(dir, 'stage2.onnx'), bytes)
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
      sha256: sha256(bytes),
      bytes: bytes.length,
      ...metaOver,
    })
  )
}

const probe = Float32Array.from(expected.probe_x.flat())

describe('stage-2 loader', () => {
  let dir: string
  beforeEach(() => {
    fs.mkdirSync(path.join(process.cwd(), '.vitest-tmp'), { recursive: true })
    dir = fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'stage2-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('verifies the fixture hash it was generated with', () => {
    expect(sha256(tiny)).toBe(expected.sha256)
  })

  it.each(['native', 'wasm'] as const)('%s backend scores like the Python runtime', async (backend: OrtBackend) => {
    writeModel(dir, tiny)
    const m = await loadStage2({ modelDir: dir, expectedSha256: expected.sha256, backends: [backend] })
    expect(m.backend).toBe(backend)
    const raw = await m.scorer.scoreRaw(probe, expected.probe_x.length)
    expected.probe_raw.forEach((p, i) => expect(raw[i]).toBeCloseTo(p, 6))
    expect(await m.scorer.scoreRaw(new Float32Array(0), 0)).toHaveLength(0)
    await m.dispose()
  })

  it('native and WASM agree on random inputs within 1e-6', async () => {
    writeModel(dir, tiny)
    const native = await loadStage2({ modelDir: dir, expectedSha256: null, backends: ['native'] })
    const wasm = await loadStage2({ modelDir: dir, expectedSha256: null, backends: ['wasm'] })
    const rows = 256
    const x = new Float32Array(rows * FEATURE_COUNT)
    let seed = 7
    for (let i = 0; i < x.length; i++) {
      seed = (seed * 1103515245 + 12345) % 2147483648
      x[i] = (seed / 2147483648 - 0.5) * 6
    }
    const a = await native.scorer.scoreRaw(x, rows)
    const b = await wasm.scorer.scoreRaw(x, rows)
    for (let i = 0; i < rows; i++) expect(Math.abs(a[i] - b[i])).toBeLessThan(1e-6)
  })

  it('refuses a model whose bytes do not match its metadata', () => {
    writeModel(dir, tiny, { sha256: 'b'.repeat(64) })
    expect(() => readVerifiedModel(dir, null)).toThrow(/does not match its metadata/)
  })

  it('refuses a consistent model that is not the one compiled into the build', () => {
    writeModel(dir, tiny)
    expect(() => readVerifiedModel(dir, 'c'.repeat(64))).toThrow(/not the model this build was made with/)
  })

  it('refuses missing metadata and schema mismatches', () => {
    expect(() => readVerifiedModel(dir, null)).toThrow(Stage2LoadError)
    writeModel(dir, tiny, { schema_version: FEATURE_SCHEMA_VERSION + 1 })
    expect(() => readVerifiedModel(dir, null)).toThrow(/feature schema/)
  })

  it('falls back to WASM when the native binding cannot load', async () => {
    writeModel(dir, tiny)
    const loadModule = (b: OrtBackend): OrtModule => {
      if (b === 'native') throw new Error('no native binary for this platform')
      return defaultLoadModule(b)
    }
    const m = await loadStage2({ modelDir: dir, expectedSha256: expected.sha256, loadModule })
    expect(m.backend).toBe('wasm')
  })

  it('reports every backend failure when none can run the model', async () => {
    writeModel(dir, tiny)
    const loadModule = (b: OrtBackend): OrtModule => {
      throw new Error(`${b} unavailable`)
    }
    await expect(loadStage2({ modelDir: dir, expectedSha256: null, loadModule })).rejects.toThrow(
      /native: native unavailable; wasm: wasm unavailable/
    )
  })

  it('releases a session whose probe inference fails before trying the next backend', async () => {
    writeModel(dir, tiny)
    const released: OrtBackend[] = []
    const loadModule = (b: OrtBackend): OrtModule => {
      const real = defaultLoadModule('native')
      return {
        ...real,
        InferenceSession: {
          async create(model: Uint8Array): Promise<OrtSession> {
            const session = await real.InferenceSession.create(model)
            return {
              inputNames: session.inputNames,
              outputNames: session.outputNames,
              run: async () => Promise.reject(new Error(`${b} probe failed`)),
              release: async (): Promise<void> => {
                released.push(b)
                await session.release?.()
              },
            }
          },
        },
      }
    }
    await expect(loadStage2({ modelDir: dir, expectedSha256: null, loadModule })).rejects.toThrow(/native probe failed/)
    expect(released).toEqual(['native', 'wasm'])
  })

  it('checks the declared input/output names and the feature buffer size', async () => {
    const ort = defaultLoadModule('native')
    const session = await ort.InferenceSession.create(tiny)
    expect(() => scorerFromSession(ort, session, { input: 'x', output: 'probabilities' })).toThrow(/no input named/)
    expect(() => scorerFromSession(ort, session, { input: 'input', output: 'p' })).toThrow(/no output named/)
    const scorer = scorerFromSession(ort, session, { input: 'input', output: 'probabilities' })
    await expect(scorer.scoreRaw(new Float32Array(3), 1)).rejects.toThrow(/feature values/)
  })
})

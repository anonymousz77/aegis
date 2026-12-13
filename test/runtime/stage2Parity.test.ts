import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { extractCandidates } from '../../src/core/secrets/candidates'
import { featurize, FEATURE_SCHEMA_VERSION } from '../../src/core/secrets/features'
import { scoreCandidates } from '../../src/core/secrets/stage2'
import { loadStage2, sha256 } from '../../src/runtime/stage2Loader'

/**
 * Training/serving parity for the shipped model. Python (aegis_ml.export) wrote
 * the fixture: generated files, every candidate's feature vector, the raw ONNX
 * score and the calibrated probability. The TypeScript runtime must reproduce
 * all of it, on both backends. Texts are stored in short parts so the fixture
 * never contains a scannable credential.
 */
interface Fixture {
  schema_version: number
  atol: number
  files: Array<{
    path: string
    parts: string[]
    candidates: Array<{ start: number; end: number; x: number[]; raw: number; p: number }>
  }>
}

const ROOT = path.resolve(__dirname, '../..')
const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/stage2/feature-parity.json'), 'utf8')) as Fixture
const modelDir = path.join(ROOT, 'models')
const meta = JSON.parse(fs.readFileSync(path.join(modelDir, 'stage2.meta.json'), 'utf8')) as { sha256: string }

describe('stage-2 training/serving parity', () => {
  it('was exported for the current feature schema and the committed model', () => {
    expect(fixture.schema_version).toBe(FEATURE_SCHEMA_VERSION)
    expect(sha256(new Uint8Array(fs.readFileSync(path.join(modelDir, 'stage2.onnx'))))).toBe(meta.sha256)
    expect(fixture.files.flatMap((f) => f.candidates).length).toBeGreaterThan(60)
  })

  it('extracts the same candidates and the same feature vectors', () => {
    for (const f of fixture.files) {
      const text = f.parts.join('')
      const candidates = extractCandidates(text)
      expect(candidates.map((c) => [c.start, c.end])).toEqual(f.candidates.map((c) => [c.start, c.end]))
      expect(featurize(text, f.path, candidates)).toEqual(f.candidates.map((c) => c.x))
    }
  })

  for (const backend of ['native', 'wasm'] as const) {
    it(`scores like the Python export on the ${backend} backend`, async () => {
      const model = await loadStage2({ modelDir, expectedSha256: meta.sha256, backends: [backend] })
      try {
        let worst = 0
        for (const f of fixture.files) {
          const scored = await scoreCandidates(f.parts.join(''), f.path, model)
          scored.forEach((s, i) => (worst = Math.max(worst, Math.abs(s.probability - f.candidates[i].p))))
        }
        expect(worst).toBeLessThan(fixture.atol)
      } finally {
        await model.dispose()
      }
    })
  }
})

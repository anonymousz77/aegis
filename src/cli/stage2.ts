/**
 * Stage-2 for the CLI: onnxruntime-web (WASM) shipped next to the bundle in
 * `dist/ort/`, the model in `dist/models/` (ADR-0004: the CLI never needs a
 * native binary). The model must match the SHA-256 compiled into the bundle
 * (ADR-0008); a bundle built without a model stays on stage-1 decisions.
 */
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { loadStage2, type OrtModule } from '../runtime/stage2Loader'
import type { Stage2Model } from '../core/secrets/stage2'
import type { Stage2Status } from './report'

/** SHA-256 of models/stage2.onnx, compiled in by esbuild; absent in unit tests. */
declare const __AEGIS_STAGE2_SHA256__: string | undefined

export function bundledModelSha256(): string | null {
  return typeof __AEGIS_STAGE2_SHA256__ === 'string' && __AEGIS_STAGE2_SHA256__ !== '' ? __AEGIS_STAGE2_SHA256__ : null
}

export function ortFromDir(dir: string): OrtModule {
  const req = createRequire(path.join(dir, 'noop.js'))
  const ort = req(path.join(dir, 'ort', 'ort.node.min.js')) as OrtModule
  if (ort.env?.wasm) {
    ort.env.wasm.numThreads = 1
    ort.env.wasm.proxy = false
  }
  return ort
}

export async function loadCliStage2(
  dir: string,
  warn: (msg: string) => void
): Promise<{ model: Stage2Model; backend: Stage2Status } | null> {
  const expected = bundledModelSha256()
  if (!expected) return null
  try {
    const model = await loadStage2({
      modelDir: path.join(dir, 'models'),
      expectedSha256: expected,
      backends: ['wasm'],
      loadModule: () => ortFromDir(dir),
    })
    return { model, backend: model.backend }
  } catch (err) {
    warn(`aegis: stage-2 model unavailable, using stage-1 decisions: ${(err as Error).message}\n`)
    return null
  }
}

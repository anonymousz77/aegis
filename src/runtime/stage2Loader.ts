import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { FEATURE_COUNT } from '../core/secrets/features'
import { parseStage2Meta, type Stage2Meta, type Stage2Model } from '../core/secrets/stage2'
import { assertOrtSilenced } from './quietOrt'
import { scorerFromSession, Stage2LoadError, type OrtModule, type OrtSession } from './stage2Scorer'

export { scorerFromSession, Stage2LoadError, type OrtModule, type OrtSession }

/**
 * Loads the stage-2 ONNX model shipped with the extension / CLI and wraps it
 * in an ONNX Runtime session (ADR-0004): the native `onnxruntime-node`
 * binding where the platform has one, otherwise — or if it fails to load —
 * the `onnxruntime-web` WebAssembly build running in Node.
 *
 * Integrity (ADR-0008): the model bytes must hash to the SHA-256 recorded in
 * `stage2.meta.json` *and* to the digest compiled into the bundle at build time,
 * so a modified file on disk is refused even if its metadata was edited too.
 */

export type OrtBackend = 'native' | 'wasm'

export interface LoadedStage2 extends Stage2Model {
  backend: OrtBackend
  dispose(): Promise<void>
}

export interface LoadOptions {
  /** Directory holding `stage2.onnx` and `stage2.meta.json`. */
  modelDir: string
  /** SHA-256 the build expects (compiled in); `null` only in tests that load ad-hoc models. */
  expectedSha256: string | null
  /** Backends to try, in order. */
  backends?: readonly OrtBackend[]
  /** Module loaders, injectable for tests. */
  loadModule?: (backend: OrtBackend) => OrtModule
}

export function defaultLoadModule(backend: OrtBackend): OrtModule {
  // Lazy requires keep the native binding and the WASM runtime out of activation;
  // both stay external to the bundle so they resolve their own binaries.
  if (backend === 'native') {
    assertOrtSilenced()
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('onnxruntime-node') as OrtModule
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const web = require('onnxruntime-web') as OrtModule
  if (web.env?.wasm) {
    web.env.wasm.numThreads = 1 // no worker threads: single-threaded inference is ~0.1 ms per batch
    web.env.wasm.proxy = false
  }
  return web
}

export function sha256(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

export function readVerifiedModel(modelDir: string, expectedSha256: string | null): { bytes: Uint8Array; meta: Stage2Meta } {
  const metaPath = path.join(modelDir, 'stage2.meta.json')
  const modelPath = path.join(modelDir, 'stage2.onnx')
  let metaJson: unknown
  try {
    metaJson = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  } catch (err) {
    throw new Stage2LoadError(`cannot read ${path.basename(metaPath)}`, [String((err as Error).message)])
  }
  const meta = parseStage2Meta(metaJson)
  const bytes = new Uint8Array(fs.readFileSync(modelPath))
  const actual = sha256(bytes)
  if (actual !== meta.sha256) throw new Stage2LoadError(`stage2.onnx SHA-256 ${actual} does not match its metadata`)
  if (expectedSha256 !== null && actual !== expectedSha256) {
    throw new Stage2LoadError(`stage2.onnx SHA-256 ${actual} is not the model this build was made with`)
  }
  return { bytes, meta }
}

export async function loadStage2(opts: LoadOptions): Promise<LoadedStage2> {
  const { bytes, meta } = readVerifiedModel(opts.modelDir, opts.expectedSha256)
  const load = opts.loadModule ?? defaultLoadModule
  const causes: string[] = []
  for (const backend of opts.backends ?? (['native', 'wasm'] as const)) {
    let session: OrtSession | undefined
    try {
      const ort = load(backend)
      session = await ort.InferenceSession.create(bytes)
      const scorer = scorerFromSession(ort, session, meta)
      // One probe row proves the backend can actually execute the graph.
      await scorer.scoreRaw(new Float32Array(FEATURE_COUNT), 1)
      const accepted = session
      return { meta, scorer, backend, dispose: async () => accepted.release?.() }
    } catch (err) {
      causes.push(`${backend}: ${(err as Error).message}`)
      // A session that was created but cannot be used must not keep its native memory.
      await session?.release?.().catch(() => undefined)
    }
  }
  throw new Stage2LoadError('no ONNX Runtime backend could run the stage-2 model', causes)
}

import * as ort from 'onnxruntime-web/wasm'
import { FEATURE_COUNT } from '../../../src/core/secrets/features'
import { parseStage2Meta, type Stage2Model } from '../../../src/core/secrets/stage2'
import { scorerFromSession, type OrtModule, type OrtSession } from '../../../src/runtime/stage2Scorer'
import { sortText, type Sorted } from './sort'

/**
 * The detector for the page. `connect-src 'none'` forbids every request, also
 * to this site, so the WebAssembly runtime and the model arrive as scripts
 * (ADR-0010) and are handed to ONNX Runtime as bytes.
 */

function bytes(base64: string): Uint8Array {
  const raw = atob(base64)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

let pending: Promise<Stage2Model | null> | undefined

async function load(): Promise<Stage2Model | null> {
  // Separate files: the runtime changes only with its version, the model only with training.
  const [model, runtime] = await Promise.all([
    import(/* @vite-ignore */ new URL('./model.js', import.meta.url).href) as Promise<{ meta: unknown; data: string | null }>,
    import(/* @vite-ignore */ new URL('./runtime.js', import.meta.url).href) as Promise<{ data: string }>,
  ])
  if (model.data === null) return null
  const meta = parseStage2Meta(model.meta)
  ort.env.wasm.numThreads = 1
  ort.env.wasm.proxy = false
  ort.env.wasm.wasmBinary = bytes(runtime.data)
  const session = await ort.InferenceSession.create(bytes(model.data))
  const scorer = scorerFromSession(ort as unknown as OrtModule, session as unknown as OrtSession, meta)
  await scorer.scoreRaw(new Float32Array(FEATURE_COUNT), 1)
  return { meta, scorer }
}

/** Loads the model once; after a failure the next call tries again. */
export function prepare(): Promise<Stage2Model | null> {
  pending ??= load().catch((err: unknown) => {
    pending = undefined
    throw err
  })
  return pending
}

export async function sort(text: string, filePath: string): Promise<Sorted> {
  return sortText(text, filePath, await prepare())
}

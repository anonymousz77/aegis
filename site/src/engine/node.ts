import * as ort from 'onnxruntime-web'
import { parseStage2Meta, type Stage2Model } from '../../../src/core/secrets/stage2'
import { scorerFromSession, type OrtModule, type OrtSession } from '../../../src/runtime/stage2Scorer'

export { POSITIONS, sortText } from './sort'

/** The same model at build time, for the cards that are part of the page. */
export async function modelFrom(data: Uint8Array | null, meta: unknown): Promise<Stage2Model | null> {
  if (!data) return null
  ort.env.wasm.numThreads = 1
  const parsed = parseStage2Meta(meta)
  const session = await ort.InferenceSession.create(data)
  return { meta: parsed, scorer: scorerFromSession(ort as unknown as OrtModule, session as unknown as OrtSession, parsed) }
}

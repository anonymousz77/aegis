/**
 * Opens the embedding model with the native ONNX Runtime, or with its
 * WebAssembly build where no native binary exists (Intel Macs, ADR-0004).
 */
import * as fs from 'node:fs'
import { defaultLoadModule, type OrtBackend, type OrtModule } from '../runtime/stage2Loader'

export interface EmbeddingSession {
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown; dims: readonly number[] }>>
}

export type OrtTensorFactory = (data: BigInt64Array, dims: readonly number[]) => unknown

interface Int64Ort {
  Tensor: new (type: 'int64', data: BigInt64Array, dims: readonly number[]) => unknown
}

export async function loadEmbeddingSession(
  onnxPath: string,
  load: (backend: OrtBackend) => OrtModule = defaultLoadModule
): Promise<{ session: EmbeddingSession; tensor: OrtTensorFactory; backend: OrtBackend }> {
  const bytes = new Uint8Array(fs.readFileSync(onnxPath))
  const causes: string[] = []
  for (const backend of ['native', 'wasm'] as const) {
    try {
      const ort = load(backend)
      const session = await ort.InferenceSession.create(bytes, {
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
        executionMode: 'sequential',
      })
      const { Tensor } = ort as unknown as Int64Ort
      return { session, tensor: (data, dims) => new Tensor('int64', data, dims), backend }
    } catch (err) {
      causes.push(`${backend}: ${(err as Error).message}`)
    }
  }
  throw new Error(`no ONNX Runtime backend could load the embedding model (${causes.join('; ')})`)
}

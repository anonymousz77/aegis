import { FEATURE_COUNT } from '../core/secrets/features'
import type { Stage2Meta, Stage2Scorer } from '../core/secrets/stage2'

/**
 * The part of the stage-2 runtime that needs neither Node nor a file system:
 * shared by the extension, the CLI and the browser demo (site/).
 */

/** The subset of the onnxruntime-node / onnxruntime-web API that stage-2 uses. */
export interface OrtModule {
  InferenceSession: {
    create(model: Uint8Array, options?: Record<string, unknown>): Promise<OrtSession>
  }
  Tensor: new (type: 'float32', data: Float32Array, dims: readonly number[]) => unknown
  env?: { wasm?: { numThreads?: number; proxy?: boolean } }
}

export interface OrtSession {
  readonly inputNames: readonly string[]
  readonly outputNames: readonly string[]
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown; dims: readonly number[] }>>
  release?(): Promise<void>
}

export class Stage2LoadError extends Error {
  constructor(
    message: string,
    readonly causes: readonly string[] = []
  ) {
    super(causes.length ? `${message}: ${causes.join('; ')}` : message)
    this.name = 'Stage2LoadError'
  }
}

/** Wraps an ORT session as a stage-2 scorer returning raw class-1 probabilities. */
export function scorerFromSession(ort: OrtModule, session: OrtSession, meta: Pick<Stage2Meta, 'input' | 'output'>): Stage2Scorer {
  if (!session.inputNames.includes(meta.input)) {
    throw new Stage2LoadError(`model has no input named "${meta.input}" (has ${session.inputNames.join(', ')})`)
  }
  if (!session.outputNames.includes(meta.output)) {
    throw new Stage2LoadError(`model has no output named "${meta.output}" (has ${session.outputNames.join(', ')})`)
  }
  return {
    async scoreRaw(features: Float32Array, rows: number): Promise<Float32Array> {
      if (features.length !== rows * FEATURE_COUNT) {
        throw new Error(`expected ${rows * FEATURE_COUNT} feature values, got ${features.length}`)
      }
      if (rows === 0) return new Float32Array(0)
      const out = await session.run({ [meta.input]: new ort.Tensor('float32', features, [rows, FEATURE_COUNT]) })
      const probs = out[meta.output]
      const data = probs.data as Float32Array
      if (probs.dims.length !== 2 || probs.dims[0] !== rows || probs.dims[1] !== 2) {
        throw new Error(`unexpected output shape [${probs.dims.join(', ')}]`)
      }
      const p1 = new Float32Array(rows)
      for (let r = 0; r < rows; r++) p1[r] = data[r * 2 + 1]
      return p1
    },
  }
}

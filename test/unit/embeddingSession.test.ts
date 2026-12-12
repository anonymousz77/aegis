import * as path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { OrtBackend, OrtModule } from '../../src/runtime/stage2Loader'
import { loadEmbeddingSession } from '../../src/workers/ortSession'

const MODEL = path.join(__dirname, '..', 'fixtures', 'stage2', 'tiny.onnx')

describe('loadEmbeddingSession', () => {
  const session = async (): Promise<{ run: () => Promise<object> }> => ({ run: async () => ({}) })
  const working = (create: ReturnType<typeof vi.fn>): OrtModule =>
    ({
      InferenceSession: { create },
      Tensor: class {
        constructor(
          readonly type: string,
          readonly data: unknown,
          readonly dims: readonly number[]
        ) {}
      },
    }) as unknown as OrtModule

  it('opens the model single-threaded: the pool provides the parallelism', async () => {
    const create = vi.fn(session)
    const { backend, tensor } = await loadEmbeddingSession(MODEL, () => working(create))
    expect(backend).toBe('native')
    expect(create).toHaveBeenCalledWith(expect.any(Uint8Array), expect.objectContaining({ intraOpNumThreads: 1 }))
    expect(tensor(new BigInt64Array(2), [1, 2])).toMatchObject({ type: 'int64', dims: [1, 2] })
  })

  it('falls back to WebAssembly where there is no native binary', async () => {
    const load = (b: OrtBackend): OrtModule => {
      if (b === 'native') throw new Error('no binary for darwin-x64')
      return working(vi.fn(session))
    }
    expect((await loadEmbeddingSession(MODEL, load)).backend).toBe('wasm')
  })

  it('names every reason when nothing works', async () => {
    const load = (b: OrtBackend): OrtModule => {
      throw new Error(`${b} broken`)
    }
    await expect(loadEmbeddingSession(MODEL, load)).rejects.toThrow(/native: native broken; wasm: wasm broken/)
  })
})

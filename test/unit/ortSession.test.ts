import { describe, expect, it, vi } from 'vitest'

const create = vi.fn(async (p: string) => ({ path: p }))
vi.mock('onnxruntime-node', () => ({ InferenceSession: { create } }))

describe('loadSession', () => {
  it('creates one session per model path and reuses it', async () => {
    const { loadSession } = await import('../../src/workers/ortSession')
    const a1 = await loadSession('/m/a.onnx')
    const a2 = await loadSession('/m/a.onnx')
    const b = await loadSession('/m/b.onnx')
    expect(a1).toBe(a2)
    expect(b).not.toBe(a1)
    expect(create).toHaveBeenCalledTimes(2)
  })
})

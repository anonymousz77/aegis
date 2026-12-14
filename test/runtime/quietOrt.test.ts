import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assertOrtSilenced, silenceOrt } from '../../src/runtime/quietOrt'

describe('telemetry of the native ONNX Runtime', () => {
  let before: string | undefined
  beforeEach(() => {
    before = process.env.ORT_DISABLE_TELEMETRY
    delete process.env.ORT_DISABLE_TELEMETRY
  })
  afterEach(() => {
    if (before === undefined) delete process.env.ORT_DISABLE_TELEMETRY
    else process.env.ORT_DISABLE_TELEMETRY = before
  })

  it('is switched off by the main thread', () => {
    assertOrtSilenced(true)
    expect(process.env.ORT_DISABLE_TELEMETRY).toBe('1')
  })

  it('keeps a worker from loading the runtime when nobody switched it off', () => {
    expect(() => assertOrtSilenced(false)).toThrow('not switched off')
    silenceOrt()
    expect(() => assertOrtSilenced(false)).not.toThrow()
  })
})

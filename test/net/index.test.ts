import { describe, expect, it } from 'vitest'
import * as path from 'node:path'
import { createGuard, embeddingModel, embeddingModelPaths, modelDirectory, NET_MANIFEST, EMBEDDING_MODEL_ID } from '../../src/net'

describe('net index helpers', () => {
  it('the default guard allows exactly the manifest URLs', () => {
    const guard = createGuard()
    expect(guard.describe().urls).toEqual(NET_MANIFEST.models.flatMap((m) => m.files.map((f) => f.url)))
    expect(guard.describe().redirectHostSuffixes).toEqual(NET_MANIFEST.allowedRedirectHostSuffixes)
  })

  it('resolves model paths', () => {
    expect(embeddingModel().id).toBe(EMBEDDING_MODEL_ID)
    expect(modelDirectory('/base', 'm')).toBe(path.join('/base', 'm'))
    const p = embeddingModelPaths('/base')
    expect(p.onnxPath).toBe(path.join('/base', EMBEDDING_MODEL_ID, 'onnx', 'model_int8.onnx'))
    expect(p.tokenizerJsonPath).toBe(path.join('/base', EMBEDDING_MODEL_ID, 'tokenizer.json'))
    expect(p.tokenizerConfigPath).toBe(path.join('/base', EMBEDDING_MODEL_ID, 'tokenizer_config.json'))
  })
})

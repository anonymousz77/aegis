import { describe, expect, it } from 'vitest'
import rawManifest from '../../src/net/manifest.json'
import { parseManifest, manifestUrls, findModel } from '../../src/net/manifest'

describe('network manifest', () => {
  it('the committed manifest is valid', () => {
    const m = parseManifest(rawManifest)
    expect(m.version).toBe(1)
    expect(m.models.length).toBeGreaterThan(0)
  })

  it('every URL is https and pinned to a 40-char commit SHA', () => {
    const m = parseManifest(rawManifest)
    for (const url of manifestUrls(m)) {
      expect(url.startsWith('https://')).toBe(true)
      expect(url).toMatch(/\/resolve\/[0-9a-f]{40}\//)
    }
  })

  it('every file has a lowercase SHA-256 and a positive size', () => {
    const m = parseManifest(rawManifest)
    for (const model of m.models) {
      for (const f of model.files) {
        expect(f.sha256).toMatch(/^[0-9a-f]{64}$/)
        expect(f.size).toBeGreaterThan(0)
      }
    }
  })

  it('rejects malformed manifests', () => {
    expect(() => parseManifest({})).toThrow()
    expect(() => parseManifest({ version: 2, allowedRedirectHostSuffixes: [], models: [] })).toThrow(/version/)
    const bad = JSON.parse(JSON.stringify(rawManifest))
    bad.models[0].files[0].sha256 = 'nothex'
    expect(() => parseManifest(bad)).toThrow(/sha256/)
    const http = JSON.parse(JSON.stringify(rawManifest))
    http.models[0].files[0].url = 'http://huggingface.co/x'
    expect(() => parseManifest(http)).toThrow(/https/)
    const abs = JSON.parse(JSON.stringify(rawManifest))
    abs.models[0].files[0].path = '/etc/passwd'
    expect(() => parseManifest(abs)).toThrow(/path/)
  })

  it('finds a model by id', () => {
    const m = parseManifest(rawManifest)
    expect(findModel(m, 'all-MiniLM-L6-v2-int8').files.map((f) => f.path)).toContain('tokenizer.json')
    expect(() => findModel(m, 'nope')).toThrow(/unknown model/)
  })
})

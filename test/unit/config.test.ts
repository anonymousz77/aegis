import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setMockConfig, resetMockConfig, fireConfigChange } from '../__mocks__/vscode'
import { ConfigService } from '../../src/extension/config'
import manifest from '../../package.json'

describe('ConfigService', () => {
  beforeEach(() => {
    resetMockConfig()
    vi.clearAllMocks()
  })

  describe('get()', () => {
    it('asks before a download by default', () => {
      expect(new ConfigService().get().askBeforeDownload).toBe(true)
    })

    it('reads an overridden setting', () => {
      setMockConfig({ 'search.askBeforeDownload': false })
      expect(new ConfigService().get().askBeforeDownload).toBe(false)
    })

    it('secretsSeverityThreshold defaults to medium', () => {
      expect(new ConfigService().get().secretsSeverityThreshold).toBe('medium')
    })

    it('has search settings with safe defaults', () => {
      const { search, stage2Enabled } = new ConfigService().get()
      expect(stage2Enabled).toBe(true)
      expect(search).toMatchObject({ enabled: true, maxChunks: 200_000 })
      expect(search.exclude).toContain('**/dist')
    })

    it('ignores search settings of the wrong type and keeps the limit in range', () => {
      setMockConfig({ 'search.exclude': ['docs', 7, null], 'search.maxChunks': 'many' })
      expect(new ConfigService().get().search).toMatchObject({ exclude: ['docs'], maxChunks: 200_000 })
      setMockConfig({ 'search.exclude': 'docs', 'search.maxChunks': 5, 'search.enabled': false })
      const { search } = new ConfigService().get()
      expect(search).toMatchObject({ enabled: false, maxChunks: 1000 })
      expect(search.exclude).toContain('**/dist')
    })

    it('matches the defaults shown in the settings editor', () => {
      const props = (manifest as { contributes: { configuration: { properties: Record<string, { default: unknown }> } } }).contributes
        .configuration.properties
      const { search, ...rest } = new ConfigService().get()
      const all: Record<string, unknown> = {
        'search.askBeforeDownload': rest.askBeforeDownload,
        secretsSeverityThreshold: rest.secretsSeverityThreshold,
        'stage2.enabled': rest.stage2Enabled,
        'search.enabled': search.enabled,
        'search.exclude': search.exclude,
        'search.maxChunks': search.maxChunks,
      }
      expect(Object.fromEntries(Object.entries(props).map(([k, v]) => [k.replace('aegis.', ''), v.default]))).toEqual(all)
    })
  })

  describe('onDidChange()', () => {
    it('fires listener when aegis config changes', () => {
      const service = new ConfigService()
      const listener = vi.fn()
      service.onDidChange(listener)
      fireConfigChange('aegis')
      expect(listener).toHaveBeenCalledOnce()
    })

    it('does not fire for unrelated config sections', () => {
      const service = new ConfigService()
      const listener = vi.fn()
      service.onDidChange(listener)
      fireConfigChange('editor')
      expect(listener).not.toHaveBeenCalled()
    })

    it('passes updated config to listener', () => {
      const service = new ConfigService()
      const listener = vi.fn()
      service.onDidChange(listener)
      setMockConfig({ 'search.askBeforeDownload': false })
      fireConfigChange('aegis')
      expect((listener.mock.calls[0][0] as { askBeforeDownload: boolean }).askBeforeDownload).toBe(false)
    })

    it('returns a disposable', () => {
      const disposable = new ConfigService().onDidChange(vi.fn())
      expect(typeof disposable.dispose).toBe('function')
    })
  })
})

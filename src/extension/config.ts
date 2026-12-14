import * as vscode from 'vscode'

export interface AegisConfig {
  askBeforeDownload: boolean
  secretsSeverityThreshold: 'high' | 'medium' | 'low'
  stage2Enabled: boolean
  search: { enabled: boolean; exclude: string[]; maxChunks: number }
}

const DEFAULTS: AegisConfig = {
  askBeforeDownload: true,
  secretsSeverityThreshold: 'medium',
  stage2Enabled: true,
  search: {
    enabled: true,
    exclude: ['**/dist', '**/build', '**/out', '**/target', '**/coverage', '**/vendor', '**/.next', '**/.turbo', '**/.aegis'],
    maxChunks: 200_000,
  },
}

/** Settings files are edited by hand, so wrong types fall back to the defaults. */
const globs = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((g): g is string => typeof g === 'string') : undefined
const chunkLimit = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(1_000_000, Math.max(1000, Math.floor(value))) : DEFAULTS.search.maxChunks

export class ConfigService {
  get(): AegisConfig {
    const cfg = vscode.workspace.getConfiguration('aegis')
    return {
      askBeforeDownload: cfg.get<boolean>('search.askBeforeDownload') ?? DEFAULTS.askBeforeDownload,
      secretsSeverityThreshold:
        cfg.get<AegisConfig['secretsSeverityThreshold']>('secretsSeverityThreshold') ??
        DEFAULTS.secretsSeverityThreshold,
      stage2Enabled: cfg.get<boolean>('stage2.enabled') ?? DEFAULTS.stage2Enabled,
      search: {
        enabled: cfg.get<boolean>('search.enabled') ?? DEFAULTS.search.enabled,
        exclude: globs(cfg.get<unknown>('search.exclude')) ?? DEFAULTS.search.exclude,
        maxChunks: chunkLimit(cfg.get<unknown>('search.maxChunks')),
      },
    }
  }

  onDidChange(listener: (cfg: AegisConfig) => void): vscode.Disposable {
    return vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('aegis')) {
        listener(this.get())
      }
    })
  }
}

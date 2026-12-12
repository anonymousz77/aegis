import type { Stage2Model } from '../core/secrets/stage2'
import { loadStage2, Stage2LoadError, type LoadedStage2, type LoadOptions } from '../runtime/stage2Loader'
import type { Logger } from './log'

/** SHA-256 of models/stage2.onnx, compiled in by esbuild (see esbuild.js); absent in unit tests. */
declare const __AEGIS_STAGE2_SHA256__: string | undefined

export function buildModelSha256(): string | null {
  return typeof __AEGIS_STAGE2_SHA256__ === 'string' && __AEGIS_STAGE2_SHA256__ !== '' ? __AEGIS_STAGE2_SHA256__ : null
}

export type Stage2State =
  | { kind: 'disabled' }
  | { kind: 'loading' }
  | { kind: 'ready'; backend: LoadedStage2['backend'] }
  | { kind: 'failed'; reason: string }

/**
 * Lazily loads the stage-2 model on first use (keeps activation cheap) and
 * hands out the shared instance. When loading fails the error is logged once,
 * the state flips to `failed`, and callers receive `null`, which makes
 * `scanWithStage2` fall back to the stage-1 pipeline (DESIGN "Failure modes").
 */
export class Stage2Service {
  private pending: Promise<LoadedStage2 | null> | undefined
  private loaded: LoadedStage2 | undefined
  private _state: Stage2State = { kind: 'loading' }
  private readonly listeners = new Set<(s: Stage2State) => void>()

  constructor(
    private readonly options: Omit<LoadOptions, 'expectedSha256'> & { expectedSha256?: string | null },
    private readonly log: Pick<Logger, 'info' | 'warn' | 'error'>,
    private enabled: () => boolean
  ) {}

  get state(): Stage2State {
    return this.enabled() ? this._state : { kind: 'disabled' }
  }

  onDidChangeState(listener: (s: Stage2State) => void): { dispose(): void } {
    this.listeners.add(listener)
    return { dispose: () => this.listeners.delete(listener) }
  }

  private setState(s: Stage2State): void {
    this._state = s
    for (const l of this.listeners) l(this.state)
  }

  /** The model, or `null` when stage-2 is disabled or unavailable. */
  async model(): Promise<Stage2Model | null> {
    if (!this.enabled()) return null
    if (this.loaded) return this.loaded
    this.pending ??= this.load()
    return this.pending
  }

  private async load(): Promise<LoadedStage2 | null> {
    const started = performance.now()
    try {
      const expectedSha256 = this.options.expectedSha256 === undefined ? buildModelSha256() : this.options.expectedSha256
      // A build made without a model never loads one found on disk later.
      if (this.options.expectedSha256 === undefined && expectedSha256 === null) {
        throw new Stage2LoadError('this build was made without a stage-2 model')
      }
      const m = await loadStage2({ ...this.options, expectedSha256 })
      this.loaded = m
      this.log.info(`stage-2 model ready (${m.backend}, ${(performance.now() - started).toFixed(0)} ms)`)
      this.setState({ kind: 'ready', backend: m.backend })
      return m
    } catch (err) {
      const reason = (err as Error).message
      this.log.error(`stage-2 model unavailable, using stage-1 decisions: ${reason}`)
      this.setState({ kind: 'failed', reason })
      return null
    }
  }

  /** Re-evaluates availability after the setting changes. */
  refresh(): void {
    this.setState(this._state)
  }

  async dispose(): Promise<void> {
    this.listeners.clear()
    await this.loaded?.dispose()
  }
}

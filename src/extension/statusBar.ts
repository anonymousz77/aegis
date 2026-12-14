import * as vscode from 'vscode'
import type { Stage2State } from './stage2Service'

/** One item that says what Aegis is doing: ready, indexing, or running without its model. */
export class AegisStatusBar {
  private readonly item: vscode.StatusBarItem
  private stage2: Stage2State = { kind: 'loading' }
  private indexing: number | null = null

  constructor(context: vscode.ExtensionContext) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
    this.item.name = 'Aegis'
    this.item.command = 'aegis.verifyOfflineMode'
    context.subscriptions.push(this.item)
    this.render()
    this.item.show()
  }

  /** Progress of the search index in percent; null when nothing is being indexed. */
  setIndexing(percent: number | null): void {
    if (percent === this.indexing) return
    this.indexing = percent
    this.render()
  }

  /** Reflects stage-2 availability; the vendor rules work either way. */
  setStage2(state: Stage2State): void {
    this.stage2 = state
    this.render()
  }

  private render(): void {
    const { stage2, indexing } = this
    const model =
      stage2.kind === 'failed'
        ? `Stage-2 model unavailable, only the vendor rules are used: ${stage2.reason}`
        : stage2.kind === 'ready'
          ? `Stage-2 model: ${stage2.backend === 'native' ? 'native' : 'WebAssembly'} runtime.`
          : stage2.kind === 'disabled'
            ? 'Stage-2 model disabled in settings.'
            : ''
    if (indexing !== null) this.item.text = `$(sync~spin) Aegis: Indexing ${indexing}%`
    else if (stage2.kind === 'failed') this.item.text = '$(warning) Aegis: Local (ML off)'
    else this.item.text = '$(shield) Aegis: Local'
    const tooltip = ['Aegis: all processing is on this computer. Click to verify.', model]
    if (indexing !== null) tooltip.unshift('Aegis is indexing your workspace for search.')
    this.item.tooltip = tooltip.filter(Boolean).join(' ')
  }

  dispose(): void {
    this.item.dispose()
  }
}

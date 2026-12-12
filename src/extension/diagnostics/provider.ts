import * as vscode from 'vscode'
import { SEVERITY_RANK, type Finding } from '../../core/secrets/pipeline'
import { scanWithStage2, type Stage2Model } from '../../core/secrets/stage2'
import type { Severity } from '../../core/secrets/rules'
import type { ConfigService } from '../config'

/** §8's stated hard cap — never scan a file bigger than this. */
const MAX_FILE_SIZE_BYTES = 1_000_000

function toDiagnosticSeverity(severity: Severity): vscode.DiagnosticSeverity {
  if (severity === 'high') return vscode.DiagnosticSeverity.Error
  if (severity === 'medium') return vscode.DiagnosticSeverity.Warning
  return vscode.DiagnosticSeverity.Information
}

export class SecretsDiagnosticProvider implements vscode.Disposable {
  private readonly collection: vscode.DiagnosticCollection
  private readonly findingsByUri = new Map<string, Finding[]>()
  /** Document version last scanned per URI, so open + focus does not scan the same text twice. */
  private readonly scannedVersion = new Map<string, number>()
  /** Latest scan request per URI; results of superseded scans are dropped. */
  private readonly generation = new Map<string, number>()
  private scanSeq = 0

  constructor(
    private readonly config: ConfigService,
    private readonly stage2: () => Promise<Stage2Model | null> = async () => null,
    private readonly onError: (err: unknown) => void = () => undefined
  ) {
    this.collection = vscode.languages.createDiagnosticCollection('aegis-secrets')
  }

  async scanDocument(document: vscode.TextDocument, opts: { force?: boolean } = {}): Promise<void> {
    if (document.uri.scheme !== 'file') return
    const key = document.uri.toString()
    if (!opts.force && typeof document.version === 'number' && this.scannedVersion.get(key) === document.version) return
    if (typeof document.version === 'number') this.scannedVersion.set(key, document.version)

    // Every scan takes a number from one counter, so an in-flight result is dropped
    // after any newer scan, an oversized edit, or a close-and-reopen of the document.
    const gen = ++this.scanSeq
    this.generation.set(key, gen)

    const text = document.getText()
    if (text.length > MAX_FILE_SIZE_BYTES) {
      this.collection.set(document.uri, undefined)
      this.findingsByUri.delete(document.uri.toString())
      return
    }

    let findings: Finding[]
    try {
      findings = await scanWithStage2(text, { filePath: document.uri.fsPath }, await this.stage2())
    } catch (err) {
      // A failing scorer must never hide rule hits: fall back to stage-1 for this scan.
      this.onError(err)
      findings = await scanWithStage2(text, { filePath: document.uri.fsPath }, null)
    }
    if (this.generation.get(key) !== gen) return // a newer scan of this document is in flight

    const thresholdRank = SEVERITY_RANK[this.config.get().secretsSeverityThreshold]
    const surfaced = findings.filter((finding) => SEVERITY_RANK[finding.severity] >= thresholdRank)

    const diagnostics = surfaced.map((finding) => {
      const range = new vscode.Range(document.positionAt(finding.startOffset), document.positionAt(finding.endOffset))
      const confidence = finding.probability === undefined ? '' : ` (ML confidence ${Math.round(finding.probability * 100)}%)`
      const diagnostic = new vscode.Diagnostic(
        range,
        `Possible ${finding.vendor}${confidence}`,
        toDiagnosticSeverity(finding.severity)
      )
      diagnostic.source = 'Aegis'
      return diagnostic
    })

    this.collection.set(document.uri, diagnostics)
    this.findingsByUri.set(document.uri.toString(), surfaced)
  }

  clear(uri: vscode.Uri): void {
    this.collection.delete(uri)
    this.findingsByUri.delete(uri.toString())
    this.scannedVersion.delete(uri.toString())
    this.generation.delete(uri.toString())
  }

  findingsFor(uri: vscode.Uri): Finding[] {
    return this.findingsByUri.get(uri.toString()) ?? []
  }

  dispose(): void {
    this.collection.dispose()
    this.findingsByUri.clear()
    this.scannedVersion.clear()
  }
}

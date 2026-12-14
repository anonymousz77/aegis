import * as fs from 'node:fs'
import * as vscode from 'vscode'
import { SEVERITY_RANK, headline, type Finding } from '../../core/secrets/pipeline'
import { FULL_SCAN_BYTES, MAX_SCAN_BYTES } from '../../core/coverage'
import { scanRulesOnly, scanWithStage2, type Decider } from '../../core/secrets/stage2'
import type { Severity } from '../../core/secrets/rules'
import { LineIndex, isInlineAllowed } from '../../core/suppress'
import { decodeText } from '../../runtime/fsutil'
import type { ConfigService } from '../config'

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
  /** Files reported by a workspace scan: their diagnostics outlive the editor tab. */
  private readonly fromWorkspaceScan = new Set<string>()

  constructor(
    private readonly config: ConfigService,
    private readonly stage2: () => Promise<Decider> = async () => null,
    private readonly onError: (err: unknown) => void = () => undefined,
    /** Inline markers, allowlist and baseline (see SuppressionStore); inline markers only by default. */
    private readonly suppress: (fsPath: string, text: string, finding: Finding, index: LineIndex) => boolean = (
      _fsPath,
      text,
      finding,
      index
    ) => isInlineAllowed(text, finding.startOffset, index)
  ) {
    this.collection = vscode.languages.createDiagnosticCollection('aegis-secrets')
  }

  async scanDocument(document: vscode.TextDocument, opts: { force?: boolean } = {}): Promise<void> {
    if (document.uri.scheme !== 'file') return
    const key = document.uri.toString()
    if (!opts.force && typeof document.version === 'number' && this.scannedVersion.get(key) === document.version) return
    if (typeof document.version === 'number') this.scannedVersion.set(key, document.version)
    await this.scanText(document.uri, document.getText(), (offset) => document.positionAt(offset))
  }

  /**
   * Scans `text` for `uri` (an open document, or a file read from disk by the
   * workspace scan) and publishes its diagnostics. Returns how many were shown,
   * how many values were over the limit per file and not scored, and whether the
   * model was needed but could not be used.
   */
  async scanText(
    uri: vscode.Uri,
    text: string,
    positionAt?: (offset: number) => vscode.Position
  ): Promise<{ findings: number; notScored: number; withoutModel: boolean }> {
    const key = uri.toString()
    if (!positionAt) this.fromWorkspaceScan.add(key)
    // Every scan takes a number from one counter, so an in-flight result is dropped
    // after any newer scan, an oversized edit, or a close-and-reopen of the document.
    const gen = ++this.scanSeq
    this.generation.set(key, gen)

    let notScored = 0
    let withoutModel = false
    if (text.length > MAX_SCAN_BYTES) {
      this.collection.set(uri, undefined)
      this.findingsByUri.delete(key)
      return { findings: 0, notScored, withoutModel }
    }

    let findings: Finding[]
    try {
      const large = text.length > FULL_SCAN_BYTES
      const decider = large ? 'rules' : await this.stage2()
      withoutModel = !large && decider === 'rules'
      findings = await scanWithStage2(text, { filePath: uri.fsPath }, decider, (n) => (notScored = n))
    } catch (err) {
      // A failing scorer must never hide rule hits.
      this.onError(err)
      withoutModel = true
      findings = scanRulesOnly(text, { filePath: uri.fsPath })
    }
    if (this.generation.get(key) !== gen) return { findings: 0, notScored, withoutModel } // a newer scan of this document is in flight

    const index = new LineIndex(text)
    const at =
      positionAt ??
      ((offset: number): vscode.Position => {
        const p = index.position(offset)
        return new vscode.Position(p.line - 1, p.column - 1)
      })
    const thresholdRank = SEVERITY_RANK[this.config.get().secretsSeverityThreshold]
    const surfaced = findings
      .filter((finding) => SEVERITY_RANK[finding.severity] >= thresholdRank)
      .filter((finding) => !this.suppress(uri.fsPath, text, finding, index))

    const diagnostics = surfaced.map((finding) => {
      const range = new vscode.Range(at(finding.startOffset), at(finding.endOffset))
      const confidence = finding.probability === undefined ? '' : ` (ML confidence ${Math.round(finding.probability * 100)}%)`
      const diagnostic = new vscode.Diagnostic(
        range,
        headline(finding) + confidence,
        toDiagnosticSeverity(finding.severity)
      )
      diagnostic.source = 'Aegis'
      diagnostic.code = finding.ruleId ?? 'generic'
      return diagnostic
    })

    this.collection.set(uri, diagnostics)
    this.findingsByUri.set(key, surfaced)
    return { findings: surfaced.length, notScored, withoutModel }
  }

  /**
   * The editor tab closed. Diagnostics of a document that was only open go
   * away; those of a file the workspace scan reported are recomputed from disk,
   * so working through the Problems list does not empty it.
   */
  async documentClosed(uri: vscode.Uri): Promise<void> {
    const keep = this.fromWorkspaceScan.has(uri.toString())
    this.clear(uri)
    if (!keep) return
    let text: string | null = null
    try {
      text = decodeText(await fs.promises.readFile(uri.fsPath), MAX_SCAN_BYTES)
    } catch {
      // deleted meanwhile
    }
    if (text !== null) await this.scanText(uri, text)
  }

  clear(uri: vscode.Uri): void {
    this.fromWorkspaceScan.delete(uri.toString())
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

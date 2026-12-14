import { vi } from 'vitest'
// Type-only: resolves to the real @types/vscode declarations (tsc ignores
// Vitest's runtime module alias), purely so mock objects can be cast to the
// real types the production code under test is declared against.
import type * as RealVSCode from 'vscode'

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}

export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15,
}

export enum ViewColumn {
  Active = -1,
  Beside = -2,
}

export enum ConfigurationTarget {
  Global = 1,
  Workspace = 2,
  WorkspaceFolder = 3,
}

export class RelativePattern {
  constructor(
    public readonly base: Uri | string,
    public readonly pattern: string
  ) {}
}

export enum DiagnosticSeverity {
  Error = 0,
  Warning = 1,
  Information = 2,
  Hint = 3,
}

export class Position {
  constructor(
    public readonly line: number,
    public readonly character: number
  ) {}
}

export class Range {
  constructor(
    public readonly start: Position,
    public readonly end: Position
  ) {}
}

export class Diagnostic {
  source?: string
  code?: string | number
  constructor(
    public range: Range,
    public message: string,
    public severity: DiagnosticSeverity = DiagnosticSeverity.Error
  ) {}
}

export class CodeActionKind {
  static readonly QuickFix = new CodeActionKind('quickfix')
  constructor(public readonly value: string) {}
}

export enum EndOfLine {
  LF = 1,
  CRLF = 2,
}

export class WorkspaceEdit {
  readonly edits: Array<{ kind: 'replace' | 'insert'; uri: Uri; range?: Range; position?: Position; text: string }> = []
  replace(uri: Uri, range: Range, text: string): void {
    this.edits.push({ kind: 'replace', uri, range, text })
  }
  insert(uri: Uri, position: Position, text: string): void {
    this.edits.push({ kind: 'insert', uri, position, text })
  }
}

export class CodeAction {
  diagnostics?: Diagnostic[]
  isPreferred?: boolean
  edit?: WorkspaceEdit
  command?: { command: string; title: string; arguments?: unknown[] }
  constructor(
    public title: string,
    public kind?: CodeActionKind
  ) {}
}

export class MarkdownString {
  value: string
  isTrusted = false
  constructor(value = '') {
    this.value = value
  }
  appendMarkdown(text: string): this {
    this.value += text
    return this
  }
  appendText(text: string): this {
    this.value += text
    return this
  }
}

export class Hover {
  constructor(
    public contents: MarkdownString | MarkdownString[],
    public range?: Range
  ) {}
}

export class Uri {
  private constructor(
    public readonly fsPath: string,
    public readonly scheme: string
  ) {}
  static file(fsPath: string): Uri {
    return new Uri(fsPath, 'file')
  }
  static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri([base.fsPath, ...parts].join('/'), base.scheme)
  }
  toString(): string {
    return `${this.scheme}://${this.fsPath}`
  }
}

class MockDiagnosticCollection {
  private readonly store = new Map<string, Diagnostic[]>()
  constructor(public readonly name: string) {}
  set(uri: { toString(): string }, diagnostics: readonly Diagnostic[] | undefined): void {
    if (diagnostics === undefined) this.store.delete(uri.toString())
    else this.store.set(uri.toString(), [...diagnostics])
  }
  get(uri: { toString(): string }): Diagnostic[] | undefined {
    return this.store.get(uri.toString())
  }
  delete(uri: { toString(): string }): void {
    this.store.delete(uri.toString())
  }
  clear(): void {
    this.store.clear()
  }
  dispose = vi.fn()
}

export const languages = {
  createDiagnosticCollection: vi.fn((name?: string) => new MockDiagnosticCollection(name ?? '')),
  registerHoverProvider: vi.fn((_selector: unknown, _provider: unknown) => ({ dispose: vi.fn() })),
  registerCodeActionsProvider: vi.fn((_selector: unknown, _provider: unknown, _meta?: unknown) => ({ dispose: vi.fn() })),
}

/**
 * Minimal vscode.TextDocument stand-in — enough for offset<->Position
 * conversion. Cast to the real TextDocument type so callers (which typecheck
 * against the real @types/vscode signatures) don't need their own casts.
 */
export function createMockTextDocument(
  text: string,
  filePath: string,
  version = 1,
  languageId = 'typescript'
): RealVSCode.TextDocument {
  const uri = Uri.file(filePath)
  const lineStarts: number[] = [0]
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') lineStarts.push(i + 1)
  }
  const doc = {
    uri,
    version,
    getText: (): string => text,
    positionAt: (offset: number): Position => {
      let line = 0
      for (let i = 1; i < lineStarts.length; i++) {
        if (lineStarts[i] > offset) break
        line = i
      }
      return new Position(line, offset - lineStarts[line])
    },
    offsetAt: (position: Position): number => lineStarts[position.line] + position.character,
    languageId,
    eol: text.includes('\r\n') ? EndOfLine.CRLF : EndOfLine.LF,
    lineAt: (line: number): { text: string } => ({
      text: text.slice(lineStarts[line], line + 1 < lineStarts.length ? lineStarts[line + 1] - 1 : text.length).replace(/\r$/, ''),
    }),
  }
  return doc as unknown as RealVSCode.TextDocument
}

let mockConfigStore: Record<string, unknown> = {}
const onDidChangeListeners: Array<(e: { affectsConfiguration: (s: string) => boolean }) => void> = []

export function setMockConfig(store: Record<string, unknown>): void {
  mockConfigStore = { ...store }
}

export function resetMockConfig(): void {
  mockConfigStore = {}
  onDidChangeListeners.length = 0
}

export function fireConfigChange(section = 'aegis'): void {
  const event = {
    affectsConfiguration: (s: string): boolean =>
      s === section || s.startsWith(section + '.'),
  }
  onDidChangeListeners.forEach(l => l(event))
}

export const window = {
  createStatusBarItem: vi.fn((_alignment?: StatusBarAlignment, _priority?: number) => ({
    text: '',
    tooltip: '',
    command: undefined as string | undefined,
    show: vi.fn(),
    hide: vi.fn(),
    dispose: vi.fn(),
  })),
  showInformationMessage: vi.fn(),
  showErrorMessage: vi.fn(async (_message: string, ..._items: string[]) => undefined as string | undefined),
  showOpenDialog: vi.fn(async (_options?: unknown) => undefined as Uri[] | undefined),
  showWarningMessage: vi.fn(async (_message: string, ..._items: string[]) => undefined as string | undefined),
  createOutputChannel: vi.fn((_name: string, _opts?: unknown) => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    appendLine: vi.fn(),
    clear: vi.fn(),
    show: vi.fn(),
    dispose: vi.fn(),
  })),
  withProgress: vi.fn(
    async <T>(
      _opts: unknown,
      task: (progress: { report: (v: unknown) => void }, token: { isCancellationRequested: boolean; onCancellationRequested: (l: () => void) => { dispose: () => void } }) => Promise<T>
    ): Promise<T> =>
      task({ report: vi.fn() }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) })
  ),
  activeTextEditor: undefined as { document: unknown } | undefined,
  visibleTextEditors: [] as Array<{ document: unknown }>,
  registerWebviewViewProvider: vi.fn((_id: string, _provider: unknown) => ({ dispose: vi.fn() })),
  showTextDocument: vi.fn(async (_uri: Uri, _options?: unknown) => undefined as unknown),
  onDidChangeActiveTextEditor: vi.fn((_listener: (editor: { document: unknown } | undefined) => void) => ({
    dispose: vi.fn(),
  })),
}

export const workspace = {
  isTrusted: true,
  getConfiguration: vi.fn((_section?: string) => ({
    get: vi.fn(<T>(key: string, defaultValue?: T): T | undefined => {
      return (key in mockConfigStore ? mockConfigStore[key] : defaultValue) as T | undefined
    }),
    has: vi.fn(() => false),
    update: vi.fn(),
    inspect: vi.fn(),
  })),
  onDidSaveTextDocument: vi.fn((_listener: (document: unknown) => void) => ({ dispose: vi.fn() })),
  textDocuments: [] as unknown[],
  workspaceFolders: undefined as Array<{ uri: Uri; name: string; index: number }> | undefined,
  getWorkspaceFolder: vi.fn((_uri: Uri) => undefined as { uri: Uri; name: string; index: number } | undefined),
  applyEdit: vi.fn(async (_edit: WorkspaceEdit) => true),
  openTextDocument: vi.fn(async (_uri: Uri) => undefined as unknown),
  findFiles: vi.fn(async (_include: string, _exclude?: string) => [] as Uri[]),
  onDidGrantWorkspaceTrust: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
  onDidChangeWorkspaceFolders: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
  createFileSystemWatcher: vi.fn((_glob: string | RelativePattern) => ({
    onDidChange: vi.fn((_f: (uri: Uri) => void) => ({ dispose: vi.fn() })),
    onDidCreate: vi.fn((_f: (uri: Uri) => void) => ({ dispose: vi.fn() })),
    onDidDelete: vi.fn((_f: (uri: Uri) => void) => ({ dispose: vi.fn() })),
    dispose: vi.fn(),
  })),
  onDidOpenTextDocument: vi.fn((_listener: (document: unknown) => void) => ({ dispose: vi.fn() })),
  onDidCloseTextDocument: vi.fn((_listener: (document: unknown) => void) => ({ dispose: vi.fn() })),
  onDidChangeConfiguration: vi.fn(
    (listener: (e: { affectsConfiguration: (s: string) => boolean }) => void) => {
      onDidChangeListeners.push(listener)
      return {
        dispose: vi.fn(() => {
          const idx = onDidChangeListeners.indexOf(listener)
          if (idx !== -1) onDidChangeListeners.splice(idx, 1)
        }),
      }
    }
  ),
}

export const commands = {
  registerCommand: vi.fn((_id: string, _callback: () => void) => ({ dispose: vi.fn() })),
  executeCommand: vi.fn(async (_id: string, ..._args: unknown[]) => undefined),
}

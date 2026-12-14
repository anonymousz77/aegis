/**
 * Editor commands of the developer workflow (DESIGN "Developer workflow"):
 * the quick-fix commands, workspace and git-history scans with progress and
 * cancellation, and the pre-commit hook installer. Everything runs locally;
 * the history scan shells out to git only (see src/cli/git.ts hardening).
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as vscode from 'vscode'
import { parseBaseline, type Baseline } from '../core/baseline'
import { describeCoverage, FULL_SCAN_BYTES, fullCoverage, MAX_SCAN_BYTES, type Coverage } from '../core/coverage'
import { LineIndex } from '../core/suppress'
import type { Decider } from '../core/secrets/stage2'
import { createEngine } from '../cli/engine'
import { commitCount, gitCommonDir, hooksDir, insideRepository, isEnvIgnored, isEnvTracked, isShallow, repoRoot } from '../cli/git'
import { scanHistory } from '../cli/history'
import { installHook, uninstallHook } from '../cli/hook'
import { CLI_INSTALL } from '../cli/install'
import { fingerprintSalt } from '../cli/salt'
import { safe } from '../cli/report'
import { decodeText, isSymlink, writeFileAtomic } from '../runtime/fsutil'
import type { SecretsDiagnosticProvider } from './diagnostics/provider'
import {
  appendDotenv,
  appendGitignore,
  dotenvKeys,
  dotenvValue,
  envReplacement,
  envVarName,
  gitignoreCoversEnv,
  pythonImportOsLine,
} from './quickfix'
import { ALLOWLIST_FILE, BASELINE_FILE, type SuppressionStore } from './suppressions'

const WORKSPACE_BATCH = 50
/** Never worth scanning; .gitignore'd build output is excluded via files.exclude / search.exclude. */
const WORKSPACE_EXCLUDE = '**/{node_modules,.git,.hg,.svn,.venv,venv,__pycache__,.tox}/**'

export function workspaceRootFor(fsPath: string): string | undefined {
  return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath))?.uri.fsPath
}

/** Error text for a notification, which renders Markdown links: brackets and control characters go. */
export function notificationText(message: string): string {
  return safe(message).replace(/[[\]()]/g, ' ')
}

/**
 * Where a file's baseline and allowlist live: the root of its repository, like
 * for the CLI and the pre-commit hook, or the workspace folder without one.
 */
export function suppressionRootFor(fsPath: string): string | undefined {
  const folder = workspaceRootFor(fsPath)
  if (!folder) return undefined
  for (let dir = path.dirname(fsPath); ; ) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return folder
    dir = parent
  }
}

/** File text, or null when the file does not exist. Any other error is thrown: the file must not be replaced. */
function readIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

// ----------------------------------------------------------------------------- move to env

export interface MoveResult {
  name: string
  gitignoreUpdated: boolean
}

/**
 * Replaces the secret at [start, end) with an environment lookup, stores the
 * value in the workspace `.env` (created 0600) and makes sure `.env` is
 * git-ignored. The source edit is applied first; nothing is written to `.env`
 * if the editor refuses it.
 */
export async function moveToEnv(document: vscode.TextDocument, start: number, end: number): Promise<MoveResult> {
  const root = workspaceRootFor(document.uri.fsPath)
  if (!root) throw new Error('Open the file inside a workspace folder to move its secret to .env.')
  const envFile = path.join(root, '.env')
  if (isSymlink(envFile)) throw new Error('.env is a symbolic link; refusing to write a secret through it.')
  const inRepo = await insideRepository(root)
  if (inRepo && (await isEnvTracked(root))) {
    throw new Error('.env is tracked by git, so the secret would be committed. Run "git rm --cached .env" first.')
  }

  const text = document.getText()
  const secret = text.slice(start, end)
  const existingEnv = readIfExists(envFile)
  const gitignore = path.join(root, '.gitignore')
  if (isSymlink(gitignore)) throw new Error('.gitignore is a symbolic link; refusing to edit it.')
  const ignoreText = readIfExists(gitignore)
  const keys = dotenvKeys(existingEnv ?? '')
  const index = new LineIndex(text)
  const pos = index.position(start)
  const lineText = index.lineText(pos.line)
  const col = pos.column - 1

  // Reuse a variable that already holds exactly this value.
  const reuse = [...keys].find((k) => (existingEnv ?? '').split(/\r?\n/).includes(`${k}=${dotenvValue(secret)}`))
  const name = reuse ?? envVarName(lineText, col, keys)
  const change = envReplacement(document.languageId, lineText, col, col + (end - start), name)
  if (change === null) throw new Error(`This ${document.languageId} code cannot read the value from the environment directly; edit it by hand.`)

  const lineStart = start - col
  const range = new vscode.Range(document.positionAt(lineStart + change.start), document.positionAt(lineStart + change.end))
  const edit = new vscode.WorkspaceEdit()
  edit.replace(document.uri, range, change.text)
  if (document.languageId === 'python') {
    const at = pythonImportOsLine(text)
    if (at !== null) {
      const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'
      edit.insert(document.uri, new vscode.Position(at, 0), `import os${eol}`)
    }
  }
  if (!(await vscode.workspace.applyEdit(edit))) throw new Error('The editor rejected the change; nothing was written to .env.')

  if (!reuse) writeFileAtomic(envFile, appendDotenv(existingEnv, name, secret), 0o600, [root])
  let gitignoreUpdated = false
  const ignored = inRepo ? await isEnvIgnored(root).catch(() => false) : gitignoreCoversEnv(ignoreText ?? '')
  if (!ignored) {
    writeFileAtomic(gitignore, appendGitignore(ignoreText), 0o644, [root])
    gitignoreUpdated = true
  }
  return { name, gitignoreUpdated }
}

// ----------------------------------------------------------------------------- workspace scan

export interface WorkspaceScanResult {
  files: number
  findings: number
  cancelled: boolean
  coverage: Coverage
}

/** The notification after a scan, with everything that was not looked at. */
export function scanSummary(r: WorkspaceScanResult): string {
  const notes = describeCoverage(r.coverage, { full: FULL_SCAN_BYTES, max: MAX_SCAN_BYTES })
  const found = r.findings === 1 ? '1 finding' : `${r.findings} findings`
  return `${r.cancelled ? 'Stopped after' : 'Scanned'} ${r.files} files: ${found} (see Problems).${notes.length > 0 ? ` ${notes.join(', ')}.` : ''}`
}

/** Scans every workspace file in batches, yielding between batches so the extension host stays responsive. */
export async function scanWorkspace(
  provider: SecretsDiagnosticProvider,
  progress: vscode.Progress<{ message?: string; increment?: number }>,
  token: vscode.CancellationToken
): Promise<WorkspaceScanResult> {
  const uris = await vscode.workspace.findFiles('**/*', WORKSPACE_EXCLUDE)
  const result: WorkspaceScanResult = { files: 0, findings: 0, cancelled: false, coverage: fullCoverage() }
  const { coverage } = result
  const scan = async (uri: vscode.Uri, text: string): Promise<void> => {
    if (text.length > MAX_SCAN_BYTES) return void coverage.tooLarge++
    result.files++
    if (text.length > FULL_SCAN_BYTES) coverage.rulesOnly++
    const r = await provider.scanText(uri, text)
    result.findings += r.findings
    coverage.notScored += r.notScored
    if (r.withoutModel) coverage.withoutModel++
  }
  for (let i = 0; i < uris.length; i += WORKSPACE_BATCH) {
    if (token.isCancellationRequested) break
    for (const uri of uris.slice(i, i + WORKSPACE_BATCH)) {
      if (uri.scheme !== 'file') continue
      // An open document may have unsaved edits: scan what the editor shows.
      const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString())
      if (open) {
        await scan(uri, open.getText())
        continue
      }
      let bytes: Buffer
      try {
        const st = fs.lstatSync(uri.fsPath)
        if (!st.isFile()) continue
        if (st.size > MAX_SCAN_BYTES) {
          coverage.tooLarge++
          continue
        }
        bytes = fs.readFileSync(uri.fsPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') coverage.unreadable++ // not one deleted since the listing
        continue
      }
      const text = decodeText(bytes, MAX_SCAN_BYTES)
      if (text === null) coverage.binary++
      else await scan(uri, text)
    }
    const done = Math.min(i + WORKSPACE_BATCH, uris.length)
    progress.report({ message: `${done} / ${uris.length} files`, increment: (100 * Math.min(WORKSPACE_BATCH, uris.length - i)) / Math.max(uris.length, 1) })
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { ...result, cancelled: token.isCancellationRequested }
}

// ----------------------------------------------------------------------------- history scan

export interface HistoryReport {
  lines: string[]
  findings: number
  commits: number
  cancelled: boolean
  /** What was not looked at; counts versions of files. */
  notes: string[]
}

function loadFingerprints(root: string, rel: string, problems: string[]): Baseline | null {
  try {
    const raw = readIfExists(path.join(root, rel))
    return raw === null ? null : parseBaseline(JSON.parse(raw))
  } catch {
    problems.push(`${rel.split(path.sep).join('/')} is not a valid Aegis fingerprint file and was ignored.`)
    return null
  }
}

/** Scans the history of the repository containing `folder`; lines are ready for an output channel. */
export async function scanGitHistory(
  folder: string,
  model: Decider,
  progress: vscode.Progress<{ message?: string; increment?: number }>,
  token: vscode.CancellationToken
): Promise<HistoryReport> {
  const root = await repoRoot(folder)
  if (!root) throw new Error(`${folder} is not inside a git repository.`)
  const total = await commitCount(root).catch(() => 0)
  const ac = new AbortController()
  const sub = token.onCancellationRequested(() => ac.abort())
  const problems: string[] = []
  const baseline = loadFingerprints(root, BASELINE_FILE, problems)
  const allowlist = loadFingerprints(root, ALLOWLIST_FILE, problems)
  const fingerprintFiles = new Set([...(baseline ? [BASELINE_FILE] : []), ...(allowlist ? [ALLOWLIST_FILE.split(path.sep).join('/')] : [])])
  const engine = createEngine({
    salt: await fingerprintSalt(root),
    baseline,
    allowlist,
    fingerprintFiles,
    stage2: model,
    onModelFailure: () => undefined, // counted, and named in the notes
  })
  let last = 0
  try {
    const result = await scanHistory(engine, root, {
      signal: ac.signal,
      onProgress: (n) => {
        const pct = total ? (100 * n) / total : 0
        progress.report({ message: `${n} / ${total || '?'} commits`, increment: pct - last })
        last = pct
      },
    })
    const lines = result.findings
      .sort((a, b) => (a.commit ?? '').localeCompare(b.commit ?? '') || a.file.localeCompare(b.file) || a.line - b.line)
      .map(
        (f) =>
          `${(f.commit ?? '').slice(0, 10)}  ${safe(path.join(root, f.file))}:${f.line}:${f.column}  ${f.severity}  ${safe(f.vendor)}  ${safe(f.maskedPreview)}`
      )
    const shallow = await isShallow(root)
    const notes = [...problems, ...describeCoverage(result.coverage, { full: FULL_SCAN_BYTES, max: MAX_SCAN_BYTES })]
    if (shallow) notes.unshift('This is a shallow clone: commits before the clone depth were not scanned. Run "git fetch --unshallow" and scan again.')
    return { lines, findings: result.findings.length, commits: result.commits, cancelled: false, notes }
  } catch (err) {
    if (ac.signal.aborted) return { lines: [], findings: 0, commits: 0, cancelled: true, notes: [] }
    throw err
  } finally {
    sub.dispose()
  }
}

// ----------------------------------------------------------------------------- hook

export async function installPreCommitHook(folder: string): Promise<string> {
  const root = await repoRoot(folder)
  if (!root) throw new Error(`${folder} is not inside a git repository.`)
  const dir = await hooksDir(root)
  const result = installHook(dir, { failOn: 'medium', confineTo: [root, await gitCommonDir(root)] })
  return `Pre-commit hook ${result} (${path.relative(root, dir) || dir}). It runs \`aegis scan --staged --fail-on medium\`; install the CLI with \`${CLI_INSTALL}\`.`
}

export async function uninstallPreCommitHook(folder: string): Promise<string> {
  const root = await repoRoot(folder)
  if (!root) throw new Error(`${folder} is not inside a git repository.`)
  const result = uninstallHook(await hooksDir(root), { confineTo: [root, await gitCommonDir(root)] })
  return result === 'absent' ? 'No Aegis pre-commit hook is installed.' : `Pre-commit hook ${result}.`
}

// ----------------------------------------------------------------------------- suppression commands

export async function suppress(
  kind: 'baseline' | 'allowlist',
  store: SuppressionStore,
  document: vscode.TextDocument,
  start: number,
  end: number,
  ruleId: string | null
): Promise<void> {
  const text = document.getText()
  const finding = { ruleId, startOffset: start, endOffset: end }
  if (kind === 'baseline') await store.addToBaseline(document.uri.fsPath, text, finding)
  else await store.addToAllowlist(document.uri.fsPath, text, finding)
}


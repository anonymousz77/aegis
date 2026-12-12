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
import { sha256Hex, utf8 } from '../core/hash'
import { LineIndex } from '../core/suppress'
import type { Stage2Model } from '../core/secrets/stage2'
import { createEngine } from '../cli/engine'
import { commitCount, gitCommonDir, hooksDir, isEnvIgnored, isTracked, repoRoot, rootCommit } from '../cli/git'
import { scanHistory } from '../cli/history'
import { installHook, uninstallHook } from '../cli/hook'
import { safe } from '../cli/report'
import { decodeText, isSymlink, writeFileAtomic } from '../runtime/fsutil'
import type { SecretsDiagnosticProvider } from './diagnostics/provider'
import {
  appendDotenv,
  appendGitignore,
  dotenvKeys,
  dotenvValue,
  envAccess,
  envVarName,
  gitignoreCoversEnv,
  literalSpan,
  pythonImportOsLine,
} from './quickfix'
import { ALLOWLIST_FILE, BASELINE_FILE, type SuppressionStore } from './suppressions'

const MAX_FILE_SIZE = 1_000_000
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

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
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
  const inRepo = (await repoRoot(root).catch(() => null)) !== null
  if (inRepo && (await isTracked(root, '.env'))) {
    throw new Error('.env is tracked by git, so the secret would be committed. Run "git rm --cached .env" first.')
  }

  const text = document.getText()
  const secret = text.slice(start, end)
  const existingEnv = readOrNull(envFile)
  const keys = dotenvKeys(existingEnv ?? '')
  const index = new LineIndex(text)
  const pos = index.position(start)
  const lineText = index.lineText(pos.line)
  const col = pos.column - 1

  // Reuse a variable that already holds exactly this value.
  const reuse = [...keys].find((k) => (existingEnv ?? '').split(/\r?\n/).includes(`${k}=${dotenvValue(secret)}`))
  const name = reuse ?? envVarName(lineText, col, keys)
  const access = envAccess(document.languageId, name)
  if (access === null) throw new Error(`Moving secrets to .env is not supported for ${document.languageId} files.`)

  const span = literalSpan(lineText, col, col + (end - start))
  const lineStart = start - col
  const from = span ? lineStart + span.start : start
  const to = span ? lineStart + span.end : end
  const edit = new vscode.WorkspaceEdit()
  edit.replace(document.uri, new vscode.Range(document.positionAt(from), document.positionAt(to)), access)
  if (document.languageId === 'python') {
    const at = pythonImportOsLine(text)
    if (at !== null) {
      const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'
      edit.insert(document.uri, new vscode.Position(at, 0), `import os${eol}`)
    }
  }
  if (!(await vscode.workspace.applyEdit(edit))) throw new Error('The editor rejected the change; nothing was written to .env.')

  if (!reuse) writeFileAtomic(envFile, appendDotenv(existingEnv, name, secret), 0o600, [root])
  const gitignore = path.join(root, '.gitignore')
  const ignoreText = readOrNull(gitignore)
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
}

/** Scans every workspace file in batches, yielding between batches so the extension host stays responsive. */
export async function scanWorkspace(
  provider: SecretsDiagnosticProvider,
  progress: vscode.Progress<{ message?: string; increment?: number }>,
  token: vscode.CancellationToken
): Promise<WorkspaceScanResult> {
  const uris = await vscode.workspace.findFiles('**/*', WORKSPACE_EXCLUDE)
  let files = 0
  let findings = 0
  for (let i = 0; i < uris.length; i += WORKSPACE_BATCH) {
    if (token.isCancellationRequested) return { files, findings, cancelled: true }
    for (const uri of uris.slice(i, i + WORKSPACE_BATCH)) {
      if (uri.scheme !== 'file') continue
      let bytes: Buffer
      try {
        const st = fs.lstatSync(uri.fsPath)
        if (!st.isFile() || st.size > MAX_FILE_SIZE) continue
        bytes = fs.readFileSync(uri.fsPath)
      } catch {
        continue
      }
      const text = decodeText(bytes, MAX_FILE_SIZE)
      if (text === null) continue
      files++
      findings += await provider.scanText(uri, text)
    }
    const done = Math.min(i + WORKSPACE_BATCH, uris.length)
    progress.report({ message: `${done} / ${uris.length} files`, increment: (100 * Math.min(WORKSPACE_BATCH, uris.length - i)) / Math.max(uris.length, 1) })
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { files, findings, cancelled: token.isCancellationRequested }
}

// ----------------------------------------------------------------------------- history scan

export interface HistoryReport {
  lines: string[]
  findings: number
  commits: number
  cancelled: boolean
}

function loadFingerprints(root: string, rel: string): Baseline | null {
  const raw = readOrNull(path.join(root, rel))
  if (raw === null) return null
  try {
    return parseBaseline(JSON.parse(raw))
  } catch {
    return null // the diagnostics path already warned about an invalid file
  }
}

/** Scans the history of the repository containing `folder`; lines are ready for an output channel. */
export async function scanGitHistory(
  folder: string,
  model: Stage2Model | null,
  progress: vscode.Progress<{ message?: string; increment?: number }>,
  token: vscode.CancellationToken
): Promise<HistoryReport> {
  const root = await repoRoot(folder)
  if (!root) throw new Error(`${folder} is not inside a git repository.`)
  const total = await commitCount(root).catch(() => 0)
  const ac = new AbortController()
  const sub = token.onCancellationRequested(() => ac.abort())
  const anchor = (await rootCommit(root)) ?? root
  const engine = createEngine({
    salt: sha256Hex(utf8(`aegis-fingerprint-salt-v1:${anchor}`)),
    baseline: loadFingerprints(root, BASELINE_FILE),
    allowlist: loadFingerprints(root, ALLOWLIST_FILE),
    stage2: model,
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
    return { lines, findings: result.findings.length, commits: result.commits, cancelled: false }
  } catch (err) {
    if (ac.signal.aborted) return { lines: [], findings: 0, commits: 0, cancelled: true }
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
  const result = installHook(dir, { failOn: 'high', confineTo: [root, await gitCommonDir(root)] })
  return `Pre-commit hook ${result} (${path.relative(root, dir) || dir}). It runs \`aegis scan --staged --fail-on high\`; install the CLI with \`npm install -g aegis-secretscan\`.`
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


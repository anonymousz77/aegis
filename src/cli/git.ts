/**
 * Thin wrappers over the git CLI. Arguments are passed as an argv array (no
 * shell), user-supplied paths always follow `--`, and output is read as bytes
 * so file content is never re-encoded by the child-process layer.
 */
import { execFile, spawn } from 'node:child_process'
import * as path from 'node:path'
import { createInterface } from 'node:readline'
import { COMMIT_MARKER, DiffParser, addedLinesByFile, type FileAdditions } from './gitdiff'

const MAX_BUFFER = 512 * 1024 * 1024

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly stderr: string
  ) {
    super(`git ${args[0]} failed: ${stderr.trim().split('\n').slice(-1)[0] ?? ''}`)
    this.name = 'GitError'
  }
}

export function runGit(cwd: string, args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', [...args], { cwd, encoding: 'buffer', maxBuffer: MAX_BUFFER, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code
        reject(code === 'ENOENT' ? new GitError(args, 'git is not installed or not on PATH') : new GitError(args, stderr.toString()))
      } else {
        resolve(stdout)
      }
    })
  })
}

const text = async (cwd: string, args: readonly string[]): Promise<string> => (await runGit(cwd, args)).toString('utf8')
const nulList = (s: string): string[] => s.split('\0').filter(Boolean)

/** Top-level directory of the repository containing `cwd`, or null. */
export async function repoRoot(cwd: string): Promise<string | null> {
  try {
    return (await text(cwd, ['rev-parse', '--show-toplevel'])).trim() || null
  } catch (err) {
    if (err instanceof GitError && /not a git repository/i.test(err.stderr)) return null
    throw err
  }
}

/** Tracked and untracked, non-ignored files under `pathspecs` (repo-relative, forward slashes). */
export async function listFiles(root: string, pathspecs: readonly string[]): Promise<string[]> {
  const out = await text(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...pathspecs])
  return [...new Set(nulList(out))]
}

/** Files added, copied, modified or renamed in the index. */
export async function stagedFiles(root: string): Promise<string[]> {
  return nulList(await text(root, ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR', '--no-renames']))
}

export function stagedBlob(root: string, file: string): Promise<Buffer> {
  return runGit(root, ['cat-file', 'blob', `:${file}`])
}

export async function stagedAddedLines(root: string): Promise<Map<string, Set<number>>> {
  const diff = await text(root, ['diff', '--cached', '--unified=0', '--no-color', '--no-ext-diff', '--no-renames', '--diff-filter=ACMR'])
  return addedLinesByFile(diff)
}

export interface HistoryOptions {
  /** Passed to `git log --since` (a date or a relative time such as "2 weeks ago"). */
  since?: string
  signal?: AbortSignal
}

/**
 * Streams the added lines of every commit reachable from HEAD (newest first)
 * without buffering the whole log. Resolves with the number of commits seen.
 */
export function streamHistory(root: string, opts: HistoryOptions, onFile: (f: FileAdditions) => void): Promise<number> {
  const args = [
    'log',
    '-p',
    '--no-color',
    '--no-ext-diff',
    '--unified=0',
    '--no-renames',
    `--format=%x00commit %H`,
    ...(opts.since ? [`--since=${opts.since}`] : []),
  ]
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('history scan aborted'))
      return
    }
    const child = spawn('git', args, { cwd: root, signal: opts.signal, windowsHide: true })
    let commits = 0
    let stderr = ''
    const parser = new DiffParser(onFile)
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on('line', (line) => {
      if (line.startsWith(COMMIT_MARKER)) commits++
      parser.push(line)
    })
    child.on('error', (err) => reject(err.name === 'AbortError' ? new Error('history scan aborted') : err))
    child.on('close', (code) => {
      if (opts.signal?.aborted) return reject(new Error('history scan aborted'))
      if (code !== 0) {
        // An empty repository has no HEAD: no history to scan.
        if (/does not have any commits|bad default revision/i.test(stderr)) return resolve(0)
        return reject(new GitError(args, stderr))
      }
      parser.end()
      resolve(commits)
    })
  })
}

/** `git rev-list --count HEAD`, for progress reporting. */
export async function commitCount(root: string, since?: string): Promise<number> {
  const out = await text(root, ['rev-list', '--count', ...(since ? [`--since=${since}`] : []), 'HEAD'])
  return Number(out.trim()) || 0
}

/** First root commit of HEAD; a stable per-repository value (used to derive the SARIF salt). */
export async function rootCommit(root: string): Promise<string | null> {
  try {
    return (await text(root, ['rev-list', '--max-parents=0', 'HEAD'])).trim().split('\n')[0] || null
  } catch {
    return null
  }
}

/** Directory git runs hooks from (honours `core.hooksPath`, worktrees and submodules). */
export async function hooksDir(root: string): Promise<string> {
  const rel = (await text(root, ['rev-parse', '--git-path', 'hooks'])).trim()
  return path.resolve(root, rel)
}

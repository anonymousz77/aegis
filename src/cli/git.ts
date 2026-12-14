/**
 * Thin wrappers over the git CLI, hardened for scanning repositories of unknown origin:
 *
 * - git is run by absolute path, resolved from absolute PATH entries outside the
 *   scanned tree, so a `git.exe` planted in a repository is never executed
 *   (Windows searches the working directory first).
 * - Arguments are an argv array (no shell); user paths always follow `--`.
 * - Diff output is forced into one parseable shape whatever the repository's
 *   config or .gitattributes say: fixed `a/` `b/` prefixes, `--text` and
 *   `--no-textconv` (a `-diff` or textconv attribute must not hide content),
 *   no external diff drivers, no colour.
 * - Output is split on LF bytes only; a bare CR inside a line stays in it.
 * - Repository config cannot run commands or hide content: fsmonitor, commit
 *   signature verification and lazy fetches are disabled, the root commit is
 *   always shown, and paths are literal (no pathspec magic).
 *
 * What remains: git reads the repository's config before any override applies, and
 * `include.path` may name a network share. The extension therefore never runs git
 * in a folder the user has not trusted; on the command line that is the user's call.
 */
import { execFile, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { COMMIT_MARKER, DiffParser, addedLinesByFile, type FileAdditions } from './gitdiff'

const MAX_BUFFER = 512 * 1024 * 1024

/** Overrides applied to every git invocation (see the module comment). */
const SAFE_CONFIG = [
  '--literal-pathspecs',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'log.showSignature=false',
  '-c',
  'log.showRoot=true',
  // A submodule diffed in "diff" mode runs git inside it, under the submodule's own config.
  '-c',
  'diff.submodule=short',
]
const SAFE_ENV: NodeJS.ProcessEnv = {
  GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_LITERAL_PATHSPECS: '1',
  // Refuse every transport (older git has no GIT_NO_LAZY_FETCH): a scan never fetches.
  GIT_ALLOW_PROTOCOL: 'none',
  // Error messages are matched below, so they must not be translated.
  LC_ALL: 'C',
  LANGUAGE: '',
}
export const gitEnv = (literal = true): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...SAFE_ENV }
  if (!literal) delete env.GIT_LITERAL_PATHSPECS
  return env
}

/** Config overrides that keep diff output parseable regardless of repository settings. */
const DIFF_CONFIG = ['-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.relative=false']
const DIFF_FLAGS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--text',
  '--unified=0',
  '--no-renames',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--submodule=short',
]

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly stderr: string,
    readonly exitCode: number | null = null
  ) {
    super(`git ${args[0]} failed: ${stderr.trim().split('\n').slice(-1)[0] ?? ''}`)
    this.name = 'GitError'
  }
}

const inside = (dir: string, root: string): boolean => {
  const rel = path.relative(root, dir)
  return rel === '' || !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
}

const realpath = (p: string): string => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

/** The outermost ancestor of `dir` (or `dir` itself) that holds a `.git` entry. */
function enclosingRepository(dir: string): string {
  let guard = dir
  for (let cur = dir; ; ) {
    const parent = path.dirname(cur)
    if (parent === cur) return guard // a .git at the filesystem root never widens the guard
    if (fs.existsSync(path.join(cur, '.git'))) guard = cur
    cur = parent
  }
}

/**
 * Absolute path of the git executable: the first absolute PATH entry that holds
 * `git` (`git.exe` on Windows) and lies outside the repository enclosing
 * `scanRoot`. Relative and empty PATH entries are ignored because they resolve
 * against the scanned directory.
 */
export function gitBinary(env: NodeJS.ProcessEnv = process.env, scanRoot: string = process.cwd()): string {
  const searchPath = env.PATH ?? env.Path ?? ''
  const name = process.platform === 'win32' ? 'git.exe' : 'git'
  const scan = realpath(scanRoot)
  const guard = enclosingRepository(scan)
  // Only when the scan itself starts at a filesystem root (a container's "/", a drive) is the
  // system's own git trusted without the containment check.
  const guardIsFsRoot = path.parse(scan).root === scan
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir) || (!guardIsFsRoot && inside(realpath(dir), guard))) continue
    const candidate = path.join(dir, name)
    try {
      const st = fs.statSync(candidate)
      if (st.isFile() && (process.platform === 'win32' || (st.mode & 0o111) !== 0)) return candidate
    } catch {
      // not in this directory
    }
  }
  throw new GitError(['--version'], 'git is not installed or not on PATH')
}

const resolvedGit = new Map<string, string>()
function git(cwd: string): string {
  const key = path.resolve(cwd)
  let bin = resolvedGit.get(key)
  if (!bin) {
    bin = gitBinary(process.env, key)
    resolvedGit.set(key, bin)
  }
  return bin
}

/** `literalPathspecs: false` only for commands that reject the mode, and only with fixed paths. */
export function runGit(cwd: string, args: readonly string[], opts: { literalPathspecs?: boolean } = {}): Promise<Buffer> {
  const literal = opts.literalPathspecs ?? true
  return new Promise((resolve, reject) => {
    let bin: string
    try {
      bin = git(cwd)
    } catch (err) {
      reject(err)
      return
    }
    const argv = [...(literal ? SAFE_CONFIG : SAFE_CONFIG.filter((a) => a !== '--literal-pathspecs')), ...args]
    execFile(bin, argv, { cwd, env: gitEnv(literal), encoding: 'buffer', maxBuffer: MAX_BUFFER, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as { code?: string | number }).code
        reject(code === 'ENOENT' ? new GitError(args, 'git is not installed or not on PATH') : new GitError(args, stderr.toString(), typeof code === 'number' ? code : null))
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

/**
 * Untracked files that git ignores. A folder that is ignored as a whole is one entry with a `/` at its end.
 * Always for the whole repository: git (2.55) dies on a path deep inside an ignored folder.
 */
export async function ignoredPaths(root: string): Promise<string[]> {
  const entries = nulList(await text(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']))
  // Where a pattern ignores every file of a folder, git prints the folder and the files.
  const folders = new Set(entries.filter((e) => e.endsWith('/')))
  const inside = (e: string): boolean => {
    for (let i = e.indexOf('/'); i >= 0 && i < e.length - 1; i = e.indexOf('/', i + 1)) if (folders.has(e.slice(0, i + 1))) return true
    return false
  }
  return entries.filter((e) => !inside(e))
}

/**
 * The ways git's index spells `paths`. After a change of letter case alone, git keeps the old spelling where the disk
 * ignores case, and its path arguments match only that one.
 */
export async function indexSpellings(root: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return []
  const depths = new Map(paths.map((p) => [p.toLowerCase(), p.split('/').length]))
  const out = await runGit(root, ['ls-files', '-z', '--cached', '--', ...paths.map((p) => `:(icase,literal)${p}`)], { literalPathspecs: false })
  const found = new Set<string>()
  for (const f of nulList(out.toString('utf8'))) {
    const parts = f.split('/')
    for (const n of new Set(depths.values())) {
      const start = parts.slice(0, n).join('/')
      if (parts.length >= n && depths.has(start.toLowerCase())) found.add(start)
    }
  }
  return [...found]
}

/** Tracked and untracked, non-ignored files under `pathspecs` (repo-relative, forward slashes). */
export async function listFiles(root: string, pathspecs: readonly string[]): Promise<string[]> {
  const specs = pathspecs.map((p) => p || '.')
  const out = await text(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...specs])
  return [...new Set(nulList(out))]
}

const GITLINK = '160000'

/**
 * Every staged path with content: all changes except deletions (type changes
 * such as symlink -> file included) and submodule entries, which have no blob.
 */
export async function stagedFiles(root: string): Promise<string[]> {
  // `:<old mode> <new mode> <old id> <new id> <status>` NUL `<path>` NUL …
  const fields = nulList(await text(root, ['diff', '--cached', '--raw', '-z', '--diff-filter=d', '--no-renames', '--ignore-submodules=none']))
  const out: string[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i].split(' ')[1] !== GITLINK) out.push(fields[i + 1])
  }
  return out
}

export async function stagedDeletions(root: string): Promise<string[]> {
  return nulList(await text(root, ['diff', '--cached', '--name-only', '-z', '--diff-filter=D', '--no-renames']))
}

export function stagedBlob(root: string, file: string): Promise<Buffer> {
  // Explicit stage 0: a path such as "1:x" must not be read as "stage 1 of x".
  return runGit(root, ['cat-file', 'blob', `:0:${file}`])
}

export async function stagedAddedLines(root: string): Promise<Map<string, Set<number>>> {
  const diff = await text(root, [...DIFF_CONFIG, 'diff', '--cached', ...DIFF_FLAGS, '--diff-filter=d'])
  return addedLinesByFile(diff)
}

/** Unscanned files at which git is paused, and below which it resumes. */
const PAUSE_ABOVE = 400
const RESUME_BELOW = 100

export interface HistoryOptions {
  /** Passed to `git log --since` (a date or a relative time such as "2 weeks ago"). */
  since?: string
  /** Repository-relative paths to limit the walk to. */
  paths?: readonly string[]
  signal?: AbortSignal
}

/**
 * Streams the added lines of every commit reachable from HEAD (newest first)
 * without buffering the whole log. Merge commits are diffed against their
 * first parent, so lines written while resolving a conflict are seen (lines
 * merged in from the other branch appear twice; callers de-duplicate).
 * When `onFile` returns promises, git is paused while too many are unsettled,
 * so a long history is never held in memory. Resolves with the number of
 * commits seen.
 */
export function streamHistory(root: string, opts: HistoryOptions, onFile: (f: FileAdditions) => unknown): Promise<number> {
  const args = [
    ...DIFF_CONFIG,
    'log',
    '-p',
    '--no-show-signature',
    ...DIFF_FLAGS,
    '--diff-merges=first-parent',
    `--format=%x00commit %H`,
    ...(opts.since ? [`--since=${opts.since}`] : []),
    ...(opts.paths?.length ? ['--', ...opts.paths.map((p) => p || '.')] : []),
  ]
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('history scan aborted'))
      return
    }
    let bin: string
    try {
      bin = git(root)
    } catch (err) {
      reject(err)
      return
    }
    const child = spawn(bin, [...SAFE_CONFIG, ...args], { cwd: root, env: gitEnv(), signal: opts.signal, windowsHide: true })
    let commits = 0
    let stderr = ''
    let pending = 0
    const settled = (): void => {
      pending--
      if (pending < RESUME_BELOW && child.stdout.isPaused()) child.stdout.resume()
    }
    const parser = new DiffParser((f) => {
      const work = onFile(f)
      if (!(work instanceof Promise)) return
      pending++
      work.then(settled, settled)
      if (pending > PAUSE_ABOVE) child.stdout.pause()
    })
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
    const onLine = (line: string): void => {
      if (line.startsWith(COMMIT_MARKER)) commits++
      parser.push(line)
    }
    const splitter = new LfSplitter(onLine)
    child.stdout.on('data', (d: Buffer) => splitter.push(d))
    child.on('error', (err) => reject(err.name === 'AbortError' ? new Error('history scan aborted') : err))
    child.on('close', (code) => {
      if (opts.signal?.aborted) return reject(new Error('history scan aborted'))
      if (code !== 0) {
        // An empty repository has no HEAD: no history to scan.
        if (/does not have any commits|bad default revision/i.test(stderr)) return resolve(0)
        return reject(new GitError(args, stderr))
      }
      splitter.end()
      parser.end()
      resolve(commits)
    })
  })
}

/** True when git tracks `.env` in `cwd` under any casing (one file on case-insensitive file systems). */
export async function isEnvTracked(cwd: string): Promise<boolean> {
  const out = await runGit(cwd, ['ls-files', '-z', '--cached', '--', ':(icase).env'], { literalPathspecs: false })
  return nulList(out.toString('utf8')).length > 0
}

/**
 * Whether `dir` is inside a git repository. Throws when a `.git` entry exists
 * but git cannot answer (missing binary, corrupt or untrusted repository), so
 * callers never mistake an unreadable repository for "no repository".
 */
export async function insideRepository(dir: string): Promise<boolean> {
  let root: string | null
  try {
    root = await repoRoot(dir)
  } catch (err) {
    if (!hasGitAncestor(dir)) return false
    throw err
  }
  if (root === null && hasGitAncestor(dir)) throw new GitError(['rev-parse'], 'git cannot read the repository containing this folder')
  return root !== null
}

function hasGitAncestor(dir: string): boolean {
  for (let cur = path.resolve(dir); ; ) {
    if (fs.existsSync(path.join(cur, '.git'))) return true
    const parent = path.dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
}

/**
 * True when git's ignore rules (every .gitignore level, info/exclude, global)
 * match the root `.env`. `git check-ignore` does not support literal pathspecs.
 */
export async function isEnvIgnored(cwd: string): Promise<boolean> {
  try {
    await runGit(cwd, ['check-ignore', '-q', '--no-index', '--', '.env'], { literalPathspecs: false })
    return true
  } catch (err) {
    if (err instanceof GitError && err.exitCode === 1) return false
    throw err
  }
}

/** True for a shallow clone, whose history scan cannot see the omitted commits. */
export async function isShallow(root: string): Promise<boolean> {
  return (await text(root, ['rev-parse', '--is-shallow-repository'])).trim() === 'true'
}

/** `git rev-list --count HEAD`, for progress reporting. */
export async function commitCount(root: string, since?: string): Promise<number> {
  const out = await text(root, ['rev-list', '--count', ...(since ? [`--since=${since}`] : []), 'HEAD'])
  return Number(out.trim()) || 0
}

/** Directory git runs hooks from (honours `core.hooksPath`, worktrees and submodules). */
/** The repository's git directory shared by all worktrees (absolute). */
export async function gitCommonDir(root: string): Promise<string> {
  return path.resolve(root, (await text(root, ['rev-parse', '--git-common-dir'])).trim())
}

export async function hooksDir(root: string): Promise<string> {
  const rel = (await text(root, ['rev-parse', '--git-path', 'hooks'])).trim()
  const dir = path.resolve(root, rel)
  // Husky v9 points core.hooksPath at `.husky/_`, which it regenerates on every
  // install and git-ignores; the hooks people edit and commit live in `.husky`.
  return path.basename(dir) === '_' && path.basename(path.dirname(dir)) === '.husky' ? path.dirname(dir) : dir
}

/** Splits a byte stream on LF (0x0A) only and decodes each line as UTF-8. */
export class LfSplitter {
  private carry: Buffer = Buffer.alloc(0)

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: Buffer): void {
    let buf = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk
    let nl = buf.indexOf(0x0a)
    while (nl !== -1) {
      this.onLine(buf.subarray(0, nl).toString('utf8'))
      buf = buf.subarray(nl + 1)
      nl = buf.indexOf(0x0a)
    }
    this.carry = Buffer.from(buf)
  }

  end(): void {
    if (this.carry.length) this.onLine(this.carry.toString('utf8'))
    this.carry = Buffer.alloc(0)
  }
}

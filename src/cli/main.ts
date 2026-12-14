/**
 * `aegis` command-line interface (DESIGN "Developer workflow").
 *
 *   aegis scan [paths…] [--staged | --history [--since <date>]] [--format text|json|sarif]
 *              [--output <file>] [--baseline <file> | --no-baseline] [--allowlist <file>]
 *              [--fail-on low|medium|high|never] [--no-stage2] [--max-file-size <bytes>] [--verbose]
 *   aegis baseline create|update [paths…] [--baseline <file>]
 *   aegis hook install [--fail-on <level>] | aegis hook uninstall
 *   aegis version
 *
 * Exit codes: 0 no finding at or above --fail-on, 1 findings at or above it, 2 usage or runtime error.
 * Offline by construction: no network module is imported (ADR-0008, enforced by lint and the egress test).
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseArgs } from 'node:util'
import {
  BaselineError,
  buildBaseline,
  newSalt,
  parseBaseline,
  serializeBaseline,
  withFindings,
  type Baseline,
  type BaselineInput,
} from '../core/baseline'
import { describeCoverage, FULL_SCAN_BYTES, fullCoverage, MAX_SCAN_BYTES, type Coverage } from '../core/coverage'
import type { Stage2Model } from '../core/secrets/stage2'
import { addSuppressed, createEngine, emptySuppressed, meetsThreshold, ModelError, type CliFinding, type Engine, type FailOn, type ScanTextOptions, type Suppressed } from './engine'
import { GitError, gitCommonDir, hooksDir, isShallow, ignoredPaths, indexSpellings, listFiles, repoRoot, stagedAddedLines, stagedBlob, stagedDeletions, stagedFiles } from './git'
import { decodeText, nodeRandom, RefusedError, within, writeFileAtomic } from '../runtime/fsutil'
import { scanHistory } from './history'
import { fingerprintSalt } from './salt'
import { installHook, uninstallHook } from './hook'
import { formatReport, safe, type OutputFormat, type ReportData, type Stage2Status } from './report'

declare const __AEGIS_CLI_VERSION__: string | undefined
export const VERSION = typeof __AEGIS_CLI_VERSION__ === 'string' ? __AEGIS_CLI_VERSION__ : '0.0.0-dev'

export const DEFAULT_BASELINE = '.aegis-baseline.json'
export const DEFAULT_ALLOWLIST = path.join('.aegis', 'allowlist.json')
/** Directories never worth scanning outside a git repository (inside one, .gitignore decides). */
const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.tox', '.mypy_cache'])

export interface CliIo {
  cwd: string
  stdout(s: string): void
  stderr(s: string): void
  color: boolean
  env: Record<string, string | undefined>
  /** Loads the stage-2 model; `null` in a build without one, an error when it is damaged. */
  loadStage2?: () => Promise<{ model: Stage2Model; backend: Stage2Status } | null>
}

class UsageError extends Error {}

export const USAGE = `Usage:
  aegis scan [paths…] [--staged | --history [--since <date>]] [--format text|json|sarif]
             [--output <file>] [--baseline <file> | --no-baseline] [--allowlist <file>]
             [--fail-on low|medium|high|never] [--no-stage2] [--max-file-size <bytes>] [--verbose]
  aegis baseline create|update [paths…] [--baseline <file>] [--no-stage2]
  aegis hook install [--fail-on low|medium|high] | aegis hook uninstall
  aegis version

Exit codes: 0 clean, 1 findings at or above --fail-on (default: medium), 2 error.
`

const FORMATS: readonly OutputFormat[] = ['text', 'json', 'sarif']
const FAIL_ON: readonly FailOn[] = ['low', 'medium', 'high', 'never']

export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv
  try {
    // Everything after `--` is a path, even one called --help.
    const end = rest.indexOf('--')
    if ((end < 0 ? rest : rest.slice(0, end)).some((a) => a === '--help' || a === '-h')) {
      io.stdout(USAGE)
      return 0
    }
    switch (command) {
      case 'scan':
        return await scanCommand(rest, io)
      case 'baseline':
        return await baselineCommand(rest, io)
      case 'hook':
        return await hookCommand(rest, io)
      case 'version':
      case '--version':
      case '-v':
        io.stdout(`${VERSION}\n`)
        return 0
      case 'help':
      case '--help':
      case '-h':
        io.stdout(USAGE)
        return 0
      default:
        throw new UsageError(command === undefined ? 'missing command' : `unknown command "${command}"`)
    }
  } catch (err) {
    // Messages can carry repository-controlled text (paths, git stderr): escape control characters.
    if (err instanceof UsageError || (err as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
      io.stderr(`aegis: ${safeLines((err as Error).message)}\n\n${USAGE}`)
    } else if (err instanceof BaselineError || err instanceof GitError || err instanceof ModelError || err instanceof RefusedError) {
      io.stderr(`aegis: ${safeLines(err.message)}\n`)
    } else {
      io.stderr(`aegis: ${safeLines((err as Error).stack ?? String(err))}\n`)
    }
    return 2
  }
}

// ----------------------------------------------------------------------------- scan

async function scanCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      format: { type: 'string', default: 'text' },
      output: { type: 'string' },
      baseline: { type: 'string' },
      'no-baseline': { type: 'boolean', default: false },
      allowlist: { type: 'string' },
      'fail-on': { type: 'string', default: 'medium' },
      'no-stage2': { type: 'boolean', default: false },
      staged: { type: 'boolean', default: false },
      history: { type: 'boolean', default: false },
      since: { type: 'string' },
      'max-file-size': { type: 'string' },
      verbose: { type: 'boolean', default: false },
    },
  })
  const format = oneOf(values.format, FORMATS, '--format')
  const failOn = oneOf(values['fail-on'], FAIL_ON, '--fail-on')
  if (values.staged && values.history) throw new UsageError('--staged and --history cannot be combined')
  if (values.since && !values.history) throw new UsageError('--since requires --history')
  const maxFileSize = values['max-file-size'] === undefined ? FULL_SCAN_BYTES : positiveInt(values['max-file-size'], '--max-file-size')

  const started = performance.now()
  const ctx = await openContext(io, positionals)
  const baselineFile = fingerprintPath(ctx, values.baseline, DEFAULT_BASELINE)
  const baseline = values['no-baseline'] ? null : loadFingerprintFile(baselineFile, values.baseline)
  const allowlist = loadAllowlist(ctx, values.allowlist)
  if (baseline) ctx.fingerprintFiles.add(toPosix(path.relative(ctx.root, baselineFile)))
  const stage2 = values['no-stage2'] || !io.loadStage2 ? null : await io.loadStage2()
  const engine = createEngine({
    salt: await fingerprintSalt(ctx.isRepo ? ctx.root : null),
    baseline,
    allowlist,
    fingerprintFiles: ctx.fingerprintFiles,
    stage2: stage2?.model ?? null,
  })
  const verbose = values.verbose ? (s: string): void => io.stderr(`${safe(s)}\n`) : (): void => undefined

  let result: ScanTotals
  if (values.history) {
    if (!ctx.isRepo) throw new UsageError('--history needs a git repository')
    if (await isShallow(ctx.root)) {
      io.stderr(
        'aegis: warning: this is a shallow clone; commits before the clone depth are not scanned (fetch the full history, e.g. fetch-depth: 0)\n'
      )
    }
    result = await scanHistory(engine, ctx.root, { since: values.since, paths: [...new Set([...ctx.pathspecs, ...ctx.typed])], maxFileSize })
    if (result.commits === 0) requireExisting(ctx)
    verbose(`history: ${result.commits} commits, ${result.files} files with additions`)
    if (result.commits === 0) io.stderr('aegis: warning: no commits matched; nothing was scanned\n')
  } else if (values.staged) {
    if (!ctx.isRepo) throw new UsageError('--staged needs a git repository')
    // A path whose deletion is staged is gone from disk and index, and valid.
    if (!(await stagedDeletions(ctx.root)).some((f) => inScope(ctx, f))) requireExisting(ctx)
    result = await scanStaged(ctx, engine, maxFileSize, verbose)
  } else {
    requireExisting(ctx)
    result = await scanFiles(ctx, engine, maxFileSize, verbose)
    if (result.files === 0) io.stderr('aegis: warning: no scannable files matched; nothing was scanned\n')
  }

  const data: ReportData = {
    toolVersion: VERSION,
    findings: result.findings,
    stats: {
      files: result.files,
      durationMs: Math.round(performance.now() - started),
      stage2: stage2?.backend ?? 'off',
      suppressed: result.suppressed,
      coverage: result.coverage,
      limits: { full: maxFileSize, max: readLimit(maxFileSize) },
      ...(result.commits !== undefined ? { commits: result.commits } : {}),
    },
  }
  const report = formatReport(data, format, { color: io.color && format === 'text' && !values.output })
  if (values.output) {
    const out = path.resolve(io.cwd, values.output)
    writeFileAtomic(out, report, 0o644, [ctx.root])
    const summary = formatReport(data, 'text', { color: false }).trimEnd().split('\n').at(-1) ?? ''
    io.stderr(`${summary}\nReport written to ${safe(path.relative(io.cwd, out) || out)}\n`)
  } else {
    io.stdout(report)
  }
  return result.findings.some((f) => meetsThreshold(f.severity, failOn)) ? 1 : 0
}

interface ScanContext {
  cwd: string
  /** Repository root (or the working directory outside a repository), absolute. */
  root: string
  isRepo: boolean
  /** Root-relative paths requested on the command line (empty = everything). */
  pathspecs: string[]
  /** The same paths in the letter case that was typed: old commits may have had that one. */
  typed: string[]
  /** The active baseline and allowlist (root-relative), whose own fingerprints are not findings. */
  fingerprintFiles: Set<string>
}

const inScope = (ctx: ScanContext, f: string): boolean =>
  ctx.pathspecs.length === 0 || ctx.pathspecs.some((p) => p === '' || f === p || f.startsWith(`${p}/`))

/** Windows and macOS find `SRC` where the disk says `src`; git does not. Returns the path the way the disk spells it. */
function onDiskCase(root: string, rel: string): string {
  let dir = root
  const parts = rel.split('/')
  for (const [i, part] of parts.entries()) {
    let names: string[]
    try {
      names = fs.readdirSync(dir)
    } catch {
      break
    }
    if (part !== '' && !names.includes(part) && fs.existsSync(path.join(dir, part))) {
      parts[i] = names.find((n) => n.toLowerCase() === part.toLowerCase()) ?? part
    }
    dir = path.join(dir, part)
  }
  return parts.join('/')
}

/** Adds the spellings of the index; for a file that the index knows, they replace the one of the disk. */
async function withIndexSpellings(root: string, given: readonly string[]): Promise<string[]> {
  const stat = (p: string): fs.BigIntStats | undefined => fs.statSync(path.join(root, p), { bigint: true, throwIfNoEntry: false })
  const spellings = process.platform === 'win32' || process.platform === 'darwin' ? await indexSpellings(root, given.filter((p) => p !== '')) : []
  const out = new Set<string>()
  for (const p of given) {
    const here = stat(p)
    const others = spellings.filter((s) => {
      if (s.toLowerCase() !== p.toLowerCase()) return false
      const there = stat(s)
      return here !== undefined && there !== undefined && here.ino === there.ino && here.dev === there.dev
    })
    if (others.length === 0 || !here?.isFile()) out.add(p)
    for (const s of others) out.add(s)
  }
  return [...out]
}

/** A mistyped path must fail the run, not pass it with zero files scanned. */
function requireExisting(ctx: ScanContext): void {
  for (const p of ctx.pathspecs) {
    if (!fs.existsSync(path.join(ctx.root, p))) throw new UsageError(`${p}: no such file or directory`)
  }
}

interface ScanTotals {
  findings: CliFinding[]
  suppressed: Suppressed
  files: number
  coverage: Coverage
  commits?: number
  /** What `coverage.leftOut` counts; a folder may end with `/`. */
  leftOut?: string[]
  /** The files of a working tree scan that were read. */
  scanned?: Set<string>
}

async function openContext(io: CliIo, positionals: readonly string[]): Promise<ScanContext> {
  const gitRoot = await repoRoot(io.cwd).catch((err: unknown) => {
    // No git on PATH: plain directory scans still work.
    if (err instanceof GitError && /not installed/.test(err.stderr)) return null
    throw err
  })
  const root = gitRoot ? path.resolve(gitRoot) : path.resolve(io.cwd)
  const typed = positionals.map((p) => {
    const full = path.resolve(io.cwd, p)
    if (!within(full, root)) throw new UsageError(`${p} is outside ${root}`)
    return toPosix(path.relative(root, full))
  })
  const given = typed.map((p) => onDiskCase(root, p))
  const pathspecs = gitRoot ? await withIndexSpellings(root, given) : given
  return { cwd: io.cwd, root, isRepo: gitRoot !== null, pathspecs, typed, fingerprintFiles: new Set() }
}

/** Values given by the user are relative to the working directory, defaults to the repository root. */
const fingerprintPath = (ctx: ScanContext, given: string | undefined, fallback: string): string =>
  given === undefined ? path.join(ctx.root, fallback) : path.resolve(ctx.cwd, given)

function loadAllowlist(ctx: ScanContext, given: string | undefined): Baseline | null {
  const full = fingerprintPath(ctx, given, DEFAULT_ALLOWLIST)
  const allowlist = loadFingerprintFile(full, given)
  if (allowlist) ctx.fingerprintFiles.add(toPosix(path.relative(ctx.root, full)))
  return allowlist
}

/** Reads a baseline or allowlist. `given` is the path the user typed, if any: then it must exist. */
function loadFingerprintFile(full: string, given?: string): Baseline | null {
  const file = given ?? path.basename(full)
  if (!fs.existsSync(full)) {
    if (given !== undefined) throw new BaselineError(`${given} does not exist`)
    return null
  }
  let json: unknown
  try {
    json = JSON.parse(fs.readFileSync(full, 'utf8'))
  } catch {
    // The parser's message quotes the file, which may be a link to anything.
    throw new BaselineError(`${file} is not valid JSON`)
  }
  try {
    return parseBaseline(json)
  } catch (err) {
    throw new BaselineError(`${file}: ${(err as Error).message.replace(/^invalid baseline: /, '')}`)
  }
}

/** Calls `leftOut` for everything under the requested paths that is not going to be read. */
async function workingTreeFiles(ctx: ScanContext, leftOut: (path: string, why: string) => void): Promise<string[]> {
  if (ctx.isRepo) {
    const files = new Set(await listFiles(ctx.root, ctx.pathspecs))
    // A file that the user names is scanned, whatever git thinks of it.
    const named = new Set(ctx.pathspecs.filter((p) => p !== '' && !files.has(p) && fs.lstatSync(path.join(ctx.root, p), { throwIfNoEntry: false })?.isFile()))
    const folders = ctx.pathspecs.length ? ctx.pathspecs.filter((p) => !named.has(p)) : ['']
    const touches = (entry: string, p: string): boolean => p === '' || entry === p || entry.startsWith(`${p}/`) || (entry.endsWith('/') && p.startsWith(entry))
    if (folders.length > 0) {
      for (const entry of await ignoredPaths(ctx.root)) if (!named.has(entry) && folders.some((p) => touches(entry, p))) leftOut(entry, 'ignored by git')
    }
    return [...files, ...named]
  }
  const out: string[] = []
  const walk = (rel: string): void => {
    const full = path.join(ctx.root, rel)
    const st = fs.lstatSync(full)
    if (st.isSymbolicLink()) return leftOut(toPosix(rel), 'a link')
    if (st.isFile()) {
      out.push(toPosix(rel))
      return
    }
    if (!st.isDirectory()) return
    for (const name of fs.readdirSync(full).sort()) {
      const child = rel ? path.join(rel, name) : name
      if (SKIP_DIRS.has(name)) {
        if (name !== '.git') leftOut(toPosix(child), 'a dependency folder')
        continue
      }
      walk(child)
    }
  }
  for (const spec of ctx.pathspecs.length ? ctx.pathspecs : ['']) walk(spec)
  return out
}

/** `--max-file-size` raises both limits, so that a user can have everything scanned. */
const readLimit = (maxFileSize: number): number => Math.max(MAX_SCAN_BYTES, maxFileSize)

/** Scans the content of one file and adds the result to `totals`. */
async function scanInto(
  totals: ScanTotals,
  engine: Engine,
  bytes: Buffer,
  file: string,
  maxFileSize: number,
  verbose: (s: string) => void,
  opts: ScanTextOptions
): Promise<void> {
  const { coverage } = totals
  const text = decodeText(bytes, readLimit(maxFileSize))
  if (text === null) {
    const binary = bytes.length <= readLimit(maxFileSize)
    coverage[binary ? 'binary' : 'tooLarge']++
    verbose(binary ? `skipped ${file}: binary` : `NOT scanned ${file}: ${bytes.length} bytes`)
    return
  }
  totals.files++
  const rulesOnly = bytes.length > maxFileSize
  if (rulesOnly) {
    coverage.rulesOnly++
    verbose(`checked ${file} with the vendor rules only: ${bytes.length} bytes`)
  }
  const r = await engine.scanText(text, file, { ...opts, rulesOnly })
  if (r.notScored > 0) verbose(`${file}: ${r.notScored} values over the limit per file not scored`)
  coverage.notScored += r.notScored
  if (r.withoutModel) coverage.withoutModel++
  totals.findings.push(...r.findings)
  addSuppressed(totals.suppressed, r.suppressed)
}

async function scanFiles(ctx: ScanContext, engine: Engine, maxFileSize: number, verbose: (s: string) => void, collect?: BaselineInput[]): Promise<ScanTotals> {
  const totals: ScanTotals = { findings: [], suppressed: emptySuppressed(), files: 0, coverage: fullCoverage() }
  const leftOut = (p: string, why: string): void => {
    totals.coverage.leftOut++
    ;(totals.leftOut ??= []).push(p)
    verbose(`left out ${p}: ${why}`)
  }
  const files = await workingTreeFiles(ctx, leftOut)
  for (const file of files) {
    const full = path.join(ctx.root, file)
    let st: fs.Stats
    try {
      st = fs.lstatSync(full)
    } catch {
      continue // listed by git but deleted in the working tree
    }
    if (!st.isFile()) {
      leftOut(file, st.isSymbolicLink() ? 'a link' : 'a repository of its own')
      continue
    }
    if (st.size > readLimit(maxFileSize)) {
      totals.coverage.tooLarge++
      verbose(`NOT scanned ${file}: ${st.size} bytes`)
      continue
    }
    ;(totals.scanned ??= new Set()).add(file)
    await scanInto(totals, engine, fs.readFileSync(full), file, maxFileSize, verbose, { collect })
  }
  return totals
}

async function scanStaged(ctx: ScanContext, engine: Engine, maxFileSize: number, verbose: (s: string) => void): Promise<ScanTotals> {
  const files = (await stagedFiles(ctx.root)).filter((f) => inScope(ctx, f))
  const added = await stagedAddedLines(ctx.root)
  const totals: ScanTotals = { findings: [], suppressed: emptySuppressed(), files: 0, coverage: fullCoverage() }
  for (const file of files) {
    const lines = added.get(file)
    if (lines && lines.size === 0) continue // only removals
    // A staged file the diff did not describe is scanned in full: fail closed.
    await scanInto(totals, engine, await stagedBlob(ctx.root, file), file, maxFileSize, verbose, lines ? { lines } : {})
  }
  return totals
}

// ----------------------------------------------------------------------------- baseline

async function baselineCommand(args: readonly string[], io: CliIo): Promise<number> {
  const [action, ...rest] = args
  if (action !== 'create' && action !== 'update') throw new UsageError('baseline needs "create" or "update"')
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: true,
    options: {
      baseline: { type: 'string' },
      allowlist: { type: 'string' },
      'no-stage2': { type: 'boolean', default: false },
      'max-file-size': { type: 'string' },
    },
  })
  const ctx = await openContext(io, positionals)
  requireExisting(ctx)
  const file = fingerprintPath(ctx, values.baseline, DEFAULT_BASELINE)
  const existing = loadFingerprintFile(file)
  ctx.fingerprintFiles.add(toPosix(path.relative(ctx.root, file)))
  if (action === 'create' && existing) {
    throw new UsageError(`${path.relative(io.cwd, file)} already exists; use "aegis baseline update" to refresh it`)
  }
  const allowlist = loadAllowlist(ctx, values.allowlist)
  const maxFileSize = values['max-file-size'] === undefined ? FULL_SCAN_BYTES : positiveInt(values['max-file-size'], '--max-file-size')
  // The same detector as `scan`: otherwise the baseline would accept other findings than the scan reports.
  const stage2 = values['no-stage2'] || !io.loadStage2 ? null : await io.loadStage2()
  const salt = existing?.salt ?? newSalt(nodeRandom)
  const engine = createEngine({ salt, allowlist, fingerprintFiles: ctx.fingerprintFiles, stage2: stage2?.model ?? null })
  const collected: BaselineInput[] = []
  const totals = await scanFiles(ctx, engine, maxFileSize, () => undefined, collected)
  // Findings of paths that were not scanned stay accepted, also those of an ignored file that was named once.
  const leftOut = (f: string): boolean => !totals.scanned?.has(f) && (totals.leftOut ?? []).some((p) => f === p || f.startsWith(p.endsWith('/') ? p : `${p}/`)) && fs.existsSync(path.join(ctx.root, f))
  const baseline = withFindings(buildBaseline(collected, { salt }), (existing?.findings ?? []).filter((f) => !inScope(ctx, f.file) || leftOut(f.file)))
  writeFileAtomic(file, serializeBaseline(baseline), 0o644, [ctx.root])
  io.stdout(`${action === 'create' ? 'Created' : 'Updated'} ${safe(path.relative(io.cwd, file))}: ${baseline.findings.length} findings from ${[`${totals.files} files`, ...describeCoverage(totals.coverage, { full: maxFileSize, max: readLimit(maxFileSize) })].join(', ')}\n`)
  return 0
}

// ----------------------------------------------------------------------------- hook

async function hookCommand(args: readonly string[], io: CliIo): Promise<number> {
  const [action, ...rest] = args
  const { values } = parseArgs({ args: rest, strict: true, options: { 'fail-on': { type: 'string', default: 'medium' } } })
  const root = await repoRoot(io.cwd)
  if (!root) throw new UsageError('hook needs a git repository')
  const dir = await hooksDir(root)
  const confineTo = [root, await gitCommonDir(root)]
  if (action === 'install') {
    const failOn = oneOf(values['fail-on'], FAIL_ON, '--fail-on')
    const result = installHook(dir, { failOn, confineTo })
    io.stdout(`pre-commit hook ${result} in ${path.relative(io.cwd, dir) || dir}\n`)
    return 0
  }
  if (action === 'uninstall') {
    const result = uninstallHook(dir, { confineTo })
    io.stdout(result === 'absent' ? 'no aegis pre-commit hook installed\n' : `pre-commit hook ${result}\n`)
    return 0
  }
  throw new UsageError('hook needs "install" or "uninstall"')
}

// ----------------------------------------------------------------------------- helpers

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], flag: string): T {
  if (value !== undefined && (allowed as readonly string[]).includes(value)) return value as T
  throw new UsageError(`${flag} must be one of: ${allowed.join(', ')}`)
}

function positiveInt(value: string, flag: string): number {
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) throw new UsageError(`${flag} must be a positive integer`)
  return n
}

const toPosix = (p: string): string => p.split(path.sep).join('/')

/** `safe()` per line, keeping the line breaks of multi-line messages. */
const safeLines = (s: string): string => s.split('\n').map(safe).join('\n')

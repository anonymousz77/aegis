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
import { BaselineError, buildBaseline, parseBaseline, serializeBaseline, type Baseline, type BaselineInput } from '../core/baseline'
import { sha256Hex, utf8 } from '../core/hash'
import type { Stage2Model } from '../core/secrets/stage2'
import { createEngine, meetsThreshold, type CliFinding, type Engine, type FailOn, type Suppressed } from './engine'
import { GitError, gitCommonDir, hooksDir, isShallow, listFiles, repoRoot, rootCommit, stagedAddedLines, stagedBlob, stagedFiles, streamHistory } from './git'
import { writeFileAtomic } from './fsutil'
import { installHook, uninstallHook } from './hook'
import { formatReport, safe, type OutputFormat, type ReportData, type Stage2Status } from './report'

declare const __AEGIS_CLI_VERSION__: string | undefined
export const VERSION = typeof __AEGIS_CLI_VERSION__ === 'string' ? __AEGIS_CLI_VERSION__ : '0.0.0-dev'

export const DEFAULT_BASELINE = '.aegis-baseline.json'
export const DEFAULT_ALLOWLIST = path.join('.aegis', 'allowlist.json')
const DEFAULT_MAX_FILE_SIZE = 1024 * 1024
const BINARY_SNIFF_BYTES = 8000
/** Directories never worth scanning outside a git repository (inside one, .gitignore decides). */
const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.tox', '.mypy_cache'])

export interface CliIo {
  cwd: string
  stdout(s: string): void
  stderr(s: string): void
  color: boolean
  env: Record<string, string | undefined>
  /** Loads the stage-2 model; `null` keeps the run on stage-1 decisions. */
  loadStage2?: () => Promise<{ model: Stage2Model; backend: Stage2Status } | null>
}

class UsageError extends Error {}

export const USAGE = `Usage:
  aegis scan [paths…] [--staged | --history [--since <date>]] [--format text|json|sarif]
             [--output <file>] [--baseline <file> | --no-baseline] [--allowlist <file>]
             [--fail-on low|medium|high|never] [--no-stage2] [--max-file-size <bytes>] [--verbose]
  aegis baseline create|update [paths…] [--baseline <file>]
  aegis hook install [--fail-on low|medium|high] | aegis hook uninstall
  aegis version

Exit codes: 0 clean, 1 findings at or above --fail-on (default: medium), 2 error.
`

const FORMATS: readonly OutputFormat[] = ['text', 'json', 'sarif']
const FAIL_ON: readonly FailOn[] = ['low', 'medium', 'high', 'never']

export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv
  try {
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
    } else if (err instanceof BaselineError || err instanceof GitError) {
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
  const maxFileSize = values['max-file-size'] === undefined ? DEFAULT_MAX_FILE_SIZE : positiveInt(values['max-file-size'], '--max-file-size')

  const started = performance.now()
  const ctx = await openContext(io, positionals)
  const baseline = values['no-baseline'] ? null : loadFingerprintFile(ctx.root, values.baseline ?? DEFAULT_BASELINE, values.baseline !== undefined)
  const allowlist = loadFingerprintFile(ctx.root, values.allowlist ?? DEFAULT_ALLOWLIST, values.allowlist !== undefined)
  const stage2 = values['no-stage2'] || !io.loadStage2 ? null : await io.loadStage2()
  const engine = createEngine({
    salt: await runSalt(ctx),
    baseline,
    allowlist,
    stage2: stage2?.model ?? null,
    onStage2Error: (err) => io.stderr(`aegis: stage-2 scoring failed, continuing with stage-1 decisions: ${safe((err as Error).message)}\n`),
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
    result = await scanHistory(ctx, engine, values.since, verbose)
    if (result.commits === 0) io.stderr('aegis: warning: no commits matched; nothing was scanned\n')
  } else if (values.staged) {
    if (!ctx.isRepo) throw new UsageError('--staged needs a git repository')
    result = await scanStaged(ctx, engine, maxFileSize, verbose)
  } else {
    result = await scanFiles(ctx, engine, maxFileSize, verbose)
  }

  const data: ReportData = {
    toolVersion: VERSION,
    findings: result.findings,
    stats: {
      files: result.files,
      durationMs: Math.round(performance.now() - started),
      stage2: stage2?.backend ?? 'off',
      suppressed: result.suppressed,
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
}

interface ScanTotals {
  findings: CliFinding[]
  suppressed: Suppressed
  files: number
  commits?: number
}

async function openContext(io: CliIo, positionals: readonly string[]): Promise<ScanContext> {
  const gitRoot = await repoRoot(io.cwd).catch((err: unknown) => {
    // No git on PATH: plain directory scans still work.
    if (err instanceof GitError && /not installed/.test(err.stderr)) return null
    throw err
  })
  const root = gitRoot ? path.resolve(gitRoot) : path.resolve(io.cwd)
  const pathspecs = positionals.map((p) => {
    const rel = path.relative(root, path.resolve(io.cwd, p))
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new UsageError(`${p} is outside ${root}`)
    return toPosix(rel)
  })
  return { cwd: io.cwd, root, isRepo: gitRoot !== null, pathspecs }
}

function loadFingerprintFile(root: string, file: string, explicit: boolean): Baseline | null {
  const full = path.resolve(root, file)
  if (!fs.existsSync(full)) {
    if (explicit) throw new BaselineError(`${file} does not exist`)
    return null
  }
  let json: unknown
  try {
    json = JSON.parse(fs.readFileSync(full, 'utf8'))
  } catch (err) {
    throw new BaselineError(`${file} is not valid JSON (${(err as Error).message})`)
  }
  try {
    return parseBaseline(json)
  } catch (err) {
    throw new BaselineError(`${file}: ${(err as Error).message.replace(/^invalid baseline: /, '')}`)
  }
}

/**
 * Salt for SARIF fingerprints when no baseline exists: stable per repository
 * (its root commit) so code scanning de-duplicates across runs.
 */
async function runSalt(ctx: ScanContext): Promise<string> {
  const anchor = (ctx.isRepo ? await rootCommit(ctx.root) : null) ?? ctx.root
  return sha256Hex(utf8(`aegis-fingerprint-salt-v1:${anchor}`))
}

const emptySuppressed = (): Suppressed => ({ inline: 0, baseline: 0, allowlist: 0 })
function addSuppressed(into: Suppressed, from: Suppressed): void {
  into.inline += from.inline
  into.baseline += from.baseline
  into.allowlist += from.allowlist
}

/** Decodes file bytes, or returns null for binary and oversized content. */
export function decodeText(bytes: Buffer, maxFileSize: number): string | null {
  if (bytes.length > maxFileSize) return null
  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return null
  const text = bytes.toString('utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

async function workingTreeFiles(ctx: ScanContext): Promise<string[]> {
  if (ctx.isRepo) return listFiles(ctx.root, ctx.pathspecs)
  const out: string[] = []
  const walk = (rel: string): void => {
    const full = path.join(ctx.root, rel)
    const st = fs.lstatSync(full)
    if (st.isSymbolicLink()) return
    if (st.isFile()) {
      out.push(toPosix(rel))
      return
    }
    if (!st.isDirectory()) return
    for (const name of fs.readdirSync(full).sort()) {
      if (SKIP_DIRS.has(name)) continue
      walk(rel ? path.join(rel, name) : name)
    }
  }
  for (const spec of ctx.pathspecs.length ? ctx.pathspecs : ['']) walk(spec)
  return out
}

async function scanFiles(ctx: ScanContext, engine: Engine, maxFileSize: number, verbose: (s: string) => void, collect?: BaselineInput[]): Promise<ScanTotals> {
  const files = await workingTreeFiles(ctx)
  const totals: ScanTotals = { findings: [], suppressed: emptySuppressed(), files: 0 }
  for (const file of files) {
    const full = path.join(ctx.root, file)
    let st: fs.Stats
    try {
      st = fs.lstatSync(full)
    } catch {
      continue // listed by git but deleted in the working tree
    }
    if (!st.isFile() || st.size > maxFileSize) {
      if (st.isFile()) verbose(`skipped ${file}: ${st.size} bytes > --max-file-size`)
      continue
    }
    const text = decodeText(fs.readFileSync(full), maxFileSize)
    if (text === null) {
      verbose(`skipped ${file}: binary`)
      continue
    }
    totals.files++
    const r = await engine.scanText(text, file, { collect })
    totals.findings.push(...r.findings)
    addSuppressed(totals.suppressed, r.suppressed)
  }
  return totals
}

async function scanStaged(ctx: ScanContext, engine: Engine, maxFileSize: number, verbose: (s: string) => void): Promise<ScanTotals> {
  const inScope = (f: string): boolean => ctx.pathspecs.length === 0 || ctx.pathspecs.some((p) => p === '' || f === p || f.startsWith(`${p}/`))
  const files = (await stagedFiles(ctx.root)).filter(inScope)
  const added = await stagedAddedLines(ctx.root)
  const totals: ScanTotals = { findings: [], suppressed: emptySuppressed(), files: 0 }
  for (const file of files) {
    const lines = added.get(file)
    if (lines && lines.size === 0) continue // only removals
    const text = decodeText(await stagedBlob(ctx.root, file), maxFileSize)
    if (text === null) {
      verbose(`skipped ${file}: binary or larger than --max-file-size`)
      continue
    }
    totals.files++
    // A staged file the diff did not describe is scanned in full: fail closed.
    const r = await engine.scanText(text, file, lines ? { lines } : {})
    totals.findings.push(...r.findings)
    addSuppressed(totals.suppressed, r.suppressed)
  }
  return totals
}

async function scanHistory(ctx: ScanContext, engine: Engine, since: string | undefined, verbose: (s: string) => void): Promise<ScanTotals> {
  // One finding per (file, secret): the oldest commit that added it (git log is newest-first).
  const byKey = new Map<string, CliFinding>()
  const suppressed = emptySuppressed()
  const files = new Set<string>()
  const pending: Promise<void>[] = []
  let chain = Promise.resolve()
  const commits = await streamHistory(ctx.root, { since, paths: ctx.pathspecs }, (f) => {
    files.add(f.file)
    const text = f.lines.map((l) => l.text).join('\n')
    chain = chain.then(async () => {
      const r = await engine.scanText(text, f.file, { commit: f.commit })
      addSuppressed(suppressed, r.suppressed)
      for (const finding of r.findings) {
        const startLine = f.lines[finding.line - 1]?.line ?? finding.line
        const endLine = f.lines[finding.endLine - 1]?.line ?? finding.endLine
        byKey.set(`${finding.file}\u0000${finding.fingerprint}`, { ...finding, line: startLine, endLine })
      }
    })
    pending.push(chain)
  })
  await Promise.all(pending)
  verbose(`history: ${commits} commits, ${files.size} files with additions`)
  return { findings: [...byKey.values()], suppressed, files: files.size, commits }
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
      'max-file-size': { type: 'string' },
    },
  })
  const ctx = await openContext(io, positionals)
  const file = path.resolve(ctx.root, values.baseline ?? DEFAULT_BASELINE)
  const existing = fs.existsSync(file) ? loadFingerprintFile(ctx.root, file, true) : null
  if (action === 'create' && existing) {
    throw new UsageError(`${path.relative(io.cwd, file)} already exists; use "aegis baseline update" to refresh it`)
  }
  const allowlist = loadFingerprintFile(ctx.root, values.allowlist ?? DEFAULT_ALLOWLIST, values.allowlist !== undefined)
  const maxFileSize = values['max-file-size'] === undefined ? DEFAULT_MAX_FILE_SIZE : positiveInt(values['max-file-size'], '--max-file-size')
  const engine = createEngine({ salt: existing?.salt ?? (await runSalt(ctx)), allowlist })
  const collected: BaselineInput[] = []
  const totals = await scanFiles(ctx, engine, maxFileSize, () => undefined, collected)
  // Never record the baseline file itself.
  const own = toPosix(path.relative(ctx.root, file))
  const entries = collected.filter((e) => e.file !== own)
  const baseline = buildBaseline(entries, existing ? { salt: existing.salt } : {})
  writeFileAtomic(file, serializeBaseline(baseline), 0o644, [ctx.root])
  io.stdout(`${action === 'create' ? 'Created' : 'Updated'} ${safe(path.relative(io.cwd, file))}: ${baseline.findings.length} findings from ${totals.files} files\n`)
  return 0
}

// ----------------------------------------------------------------------------- hook

async function hookCommand(args: readonly string[], io: CliIo): Promise<number> {
  const [action, ...rest] = args
  const { values } = parseArgs({ args: rest, strict: true, options: { 'fail-on': { type: 'string', default: 'high' } } })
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

/**
 * Git-history scan shared by `aegis scan --history` and the editor command
 * *Aegis: Scan Git History*. Every added line of every commit is scanned; a
 * secret is reported once per file, at the oldest commit that added it.
 */
import { addSuppressed, emptySuppressed, type CliFinding, type Engine, type Suppressed, type TextScanResult } from './engine'
import type { FileAdditions } from './gitdiff'
import { runGit, streamHistory } from './git'
import { FULL_SCAN_BYTES, fullCoverage, MAX_SCAN_BYTES, type Coverage } from '../core/coverage'
import { decodeText, isBinaryContent } from '../runtime/fsutil'

export interface HistoryScanResult {
  findings: CliFinding[]
  suppressed: Suppressed
  /** Files with at least one added line. */
  files: number
  commits: number
  /** Counts additions, not files. */
  coverage: Coverage
}

export interface HistoryScanOptions {
  since?: string
  paths?: readonly string[]
  signal?: AbortSignal
  /** Larger additions are checked with the vendor rules only, like larger files in every other mode. */
  maxFileSize?: number
  /** Called with the number of commits whose additions have been scanned so far. */
  onProgress?: (commitsScanned: number) => void
}

const MAX_PEM_LINE = 4096

/** A line of a PEM body, possibly quoted and concatenated inside source code. */
export function isPemBodyLine(line: string): boolean {
  if (line.length > MAX_PEM_LINE) return false
  return /^[A-Za-z0-9+/=]{40,}$/.test(line.replace(/\\n/g, '').replace(/[\s"'`,;\\]/g, ''))
}
const PEM_BEGIN = /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY/

/**
 * Joins added lines, with an empty line wherever the file has a gap, so lines
 * of different hunks are never treated as neighbours. `lines[i]` is the file
 * line number of text line `i + 1`.
 */
function additionsText(f: FileAdditions): { text: string; lines: number[] } {
  const out: string[] = []
  const lines: number[] = []
  let prev = -1
  for (const l of f.lines) {
    if (prev !== -1 && l.line !== prev + 1) {
      out.push('')
      lines.push(prev)
    }
    out.push(l.text)
    lines.push(l.line)
    prev = l.line
  }
  return { text: out.join('\n'), lines }
}

export async function scanHistory(engine: Engine, root: string, opts: HistoryScanOptions = {}): Promise<HistoryScanResult> {
  const full = opts.maxFileSize ?? FULL_SCAN_BYTES
  const max = Math.max(MAX_SCAN_BYTES, full)
  // git log is newest-first, so the last write per key is the oldest commit.
  const byKey = new Map<string, CliFinding>()
  const suppressed = emptySuppressed()
  const files = new Set<string>()
  const seenCommits = new Set<string>()
  const keep = (r: Pick<TextScanResult, 'findings' | 'suppressed'>, map: (line: number) => number): void => {
    addSuppressed(suppressed, r.suppressed)
    for (const f of r.findings) {
      byKey.set(`${f.file}\u0000${f.fingerprint}`, { ...f, line: map(f.line), endLine: map(f.endLine) })
    }
  }

  const coverage = fullCoverage()
  /** Decided on the file itself, like in the other modes: one NUL in an added line proves nothing. */
  const isBinary = async (f: FileAdditions): Promise<boolean> =>
    !f.commit || isBinaryContent(await runGit(root, ['cat-file', 'blob', `${f.commit}:${f.file}`]))

  const scanAdditions = async (f: FileAdditions): Promise<void> => {
    const { text, lines } = additionsText(f)
    if (text.length > max) return void coverage.tooLarge++
    if (text.includes('\0') && (await isBinary(f))) return void coverage.binary++
    const rulesOnly = text.length > full
    if (rulesOnly) coverage.rulesOnly++
    const r = await engine.scanText(text, f.file, { commit: f.commit, rulesOnly })
    coverage.notScored += r.notScored
    if (r.withoutModel) coverage.withoutModel++
    keep(r, (n) => lines[n - 1] ?? n)
    // A rotated key changes only the body of a PEM block; the BEGIN line is not
    // part of the diff. Scan the whole version of the file for such blocks.
    if (f.commit && !PEM_BEGIN.test(text) && f.lines.some((l) => isPemBodyLine(l.text))) {
      const whole = decodeText(await runGit(root, ['cat-file', 'blob', `${f.commit}:${f.file}`]), max)
      if (whole === null || !PEM_BEGIN.test(whole)) return
      const blocks = await engine.scanText(whole, f.file, { commit: f.commit, lines: new Set(f.lines.map((l) => l.line)), rulesOnly: true })
      keep({ findings: blocks.findings.filter((x) => x.ruleId === 'private-key'), suppressed: emptySuppressed() }, (n) => n)
    }
  }

  let chain = Promise.resolve()
  const commits = await streamHistory(root, { since: opts.since, paths: opts.paths, signal: opts.signal }, (f) => {
    files.add(f.file)
    chain = chain.then(async () => {
      await scanAdditions(f)
      if (f.commit && !seenCommits.has(f.commit)) {
        seenCommits.add(f.commit)
        opts.onProgress?.(seenCommits.size)
      }
    })
    return chain
  })
  await chain
  return { findings: [...byKey.values()], suppressed, files: files.size, commits, coverage }
}

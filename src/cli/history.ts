/**
 * Git-history scan shared by `aegis scan --history` and the editor command
 * *Aegis: Scan Git History*. Every added line of every commit is scanned; a
 * secret is reported once per file, at the oldest commit that added it.
 */
import { addSuppressed, emptySuppressed, type CliFinding, type Engine, type Suppressed, type TextScanResult } from './engine'
import type { FileAdditions } from './gitdiff'
import { runGit, streamHistory } from './git'
import { decodeText, isBinaryContent } from '../runtime/fsutil'

const DEFAULT_MAX_FILE_SIZE = 1024 * 1024

export interface HistoryScanResult {
  findings: CliFinding[]
  suppressed: Suppressed
  /** Files with at least one added line. */
  files: number
  commits: number
  /** Additions not scanned because the file is binary or they exceed the size limit. */
  skipped: number
}

export interface HistoryScanOptions {
  since?: string
  paths?: readonly string[]
  signal?: AbortSignal
  /** Additions larger than this, and binary ones, are skipped like in every other mode. */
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
  const maxFileSize = opts.maxFileSize ?? DEFAULT_MAX_FILE_SIZE
  // git log is newest-first, so the last write per key is the oldest commit.
  const byKey = new Map<string, CliFinding>()
  const suppressed = emptySuppressed()
  const files = new Set<string>()
  const seenCommits = new Set<string>()
  const keep = (r: TextScanResult, map: (line: number) => number): void => {
    addSuppressed(suppressed, r.suppressed)
    for (const f of r.findings) {
      byKey.set(`${f.file}\u0000${f.fingerprint}`, { ...f, line: map(f.line), endLine: map(f.endLine) })
    }
  }

  let skipped = 0
  /** Decided on the file itself, like in the other modes: one NUL in an added line proves nothing. */
  const isBinary = async (f: FileAdditions): Promise<boolean> =>
    !f.commit || isBinaryContent(await runGit(root, ['cat-file', 'blob', `${f.commit}:${f.file}`]))

  const scanAdditions = async (f: FileAdditions): Promise<void> => {
    const { text, lines } = additionsText(f)
    if (text.length > maxFileSize || (text.includes('\0') && (await isBinary(f)))) {
      skipped++
      return
    }
    keep(await engine.scanText(text, f.file, { commit: f.commit }), (n) => lines[n - 1] ?? n)
    // A rotated key changes only the body of a PEM block; the BEGIN line is not
    // part of the diff. Scan the whole version of the file for such blocks.
    if (f.commit && !PEM_BEGIN.test(text) && f.lines.some((l) => isPemBodyLine(l.text))) {
      const full = decodeText(await runGit(root, ['cat-file', 'blob', `${f.commit}:${f.file}`]), maxFileSize)
      if (full === null || !PEM_BEGIN.test(full)) return
      const r = await engine.scanText(full, f.file, { commit: f.commit, lines: new Set(f.lines.map((l) => l.line)) })
      keep({ findings: r.findings.filter((x) => x.ruleId === 'private-key'), suppressed: emptySuppressed() }, (n) => n)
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
  return { findings: [...byKey.values()], suppressed, files: files.size, commits, skipped }
}

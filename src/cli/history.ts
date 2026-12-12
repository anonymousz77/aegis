/**
 * Git-history scan shared by `aegis scan --history` and the editor command
 * *Aegis: Scan Git History*. Every added line of every commit is scanned; a
 * secret is reported once per file, at the oldest commit that added it.
 */
import { addSuppressed, emptySuppressed, type CliFinding, type Engine, type Suppressed } from './engine'
import { streamHistory } from './git'

export interface HistoryScanResult {
  findings: CliFinding[]
  suppressed: Suppressed
  /** Files with at least one added line. */
  files: number
  commits: number
}

export interface HistoryScanOptions {
  since?: string
  paths?: readonly string[]
  signal?: AbortSignal
  /** Called with the number of commits whose additions have been scanned so far. */
  onProgress?: (commitsScanned: number) => void
}

export async function scanHistory(engine: Engine, root: string, opts: HistoryScanOptions = {}): Promise<HistoryScanResult> {
  // git log is newest-first, so the last write per key is the oldest commit.
  const byKey = new Map<string, CliFinding>()
  const suppressed = emptySuppressed()
  const files = new Set<string>()
  const seenCommits = new Set<string>()
  let chain = Promise.resolve()
  const commits = await streamHistory(root, { since: opts.since, paths: opts.paths, signal: opts.signal }, (f) => {
    files.add(f.file)
    const text = f.lines.map((l) => l.text).join('\n')
    chain = chain.then(async () => {
      const r = await engine.scanText(text, f.file, { commit: f.commit })
      addSuppressed(suppressed, r.suppressed)
      for (const finding of r.findings) {
        const line = f.lines[finding.line - 1]?.line ?? finding.line
        const endLine = f.lines[finding.endLine - 1]?.line ?? finding.endLine
        byKey.set(`${finding.file}\u0000${finding.fingerprint}`, { ...finding, line, endLine })
      }
      if (f.commit && !seenCommits.has(f.commit)) {
        seenCommits.add(f.commit)
        opts.onProgress?.(seenCommits.size)
      }
    })
  })
  await chain
  return { findings: [...byKey.values()], suppressed, files: files.size, commits }
}


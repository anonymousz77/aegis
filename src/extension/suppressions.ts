/**
 * Suppression for the editor (ADR-0009): inline `aegis-allow` markers, the
 * workspace allowlist (`.aegis/allowlist.json`) and baseline
 * (`.aegis-baseline.json`). Files are re-read only when their mtime changes;
 * an invalid file is ignored with one warning and never executed.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  addEntries,
  buildBaseline,
  isFingerprintLine,
  newSalt,
  parseBaseline,
  serializeBaseline,
  type Baseline,
  type BaselineInput,
} from '../core/baseline'
import { LineIndex, isInlineAllowed } from '../core/suppress'
import { safe } from '../cli/report'
import { nodeRandom, writeFileAtomic } from '../runtime/fsutil'

export const BASELINE_FILE = '.aegis-baseline.json'
export const ALLOWLIST_FILE = path.join('.aegis', 'allowlist.json')

export interface SpanFinding {
  ruleId: string | null
  startOffset: number
  endOffset: number
}

const lineAt = (text: string, offset: number): string => {
  const end = text.indexOf('\n', offset)
  return text.slice(text.lastIndexOf('\n', offset - 1) + 1, end === -1 ? text.length : end)
}

interface Cached {
  mtimeMs: number
  value: Baseline | null
}

export class SuppressionStore {
  private readonly cache = new Map<string, Cached>()
  private readonly warned = new Set<string>()

  constructor(
    /** Directory holding a file's fingerprint files (its repository root), or undefined outside every workspace folder. */
    private readonly rootFor: (fsPath: string) => string | undefined,
    /** `message` is fixed text, safe for a notification; `detail` may quote the file and belongs in the log. */
    private readonly warn: (message: string, detail: string) => void
  ) {}

  isSuppressed(fsPath: string, text: string, f: SpanFinding, index?: LineIndex): boolean {
    if (isInlineAllowed(text, f.startOffset, index)) return true
    const root = this.rootFor(fsPath)
    if (!root) return false
    const secret = text.slice(f.startOffset, f.endOffset)
    for (const rel of [ALLOWLIST_FILE, BASELINE_FILE]) {
      const store = this.load(path.join(root, rel))
      if (store && path.resolve(fsPath) === path.resolve(root, rel) && isFingerprintLine(lineAt(text, f.startOffset))) return true
      if (store?.has(store.fingerprintOf({ ruleId: f.ruleId, secret }))) return true
    }
    return false
  }

  addToBaseline(fsPath: string, text: string, f: SpanFinding): Promise<void> {
    return this.add(BASELINE_FILE, fsPath, text, f)
  }

  addToAllowlist(fsPath: string, text: string, f: SpanFinding): Promise<void> {
    return this.add(ALLOWLIST_FILE, fsPath, text, f)
  }

  private async add(rel: string, fsPath: string, text: string, f: SpanFinding): Promise<void> {
    const root = this.rootFor(fsPath)
    if (!root) throw new Error('the file is not inside a workspace folder')
    const target = path.join(root, rel)
    const entry: BaselineInput = {
      ruleId: f.ruleId,
      secret: text.slice(f.startOffset, f.endOffset),
      file: path.relative(root, fsPath).split(path.sep).join('/'),
      line: new LineIndex(text).position(f.startOffset).line,
    }
    const existing = fs.existsSync(target) ? this.load(target) : null
    if (fs.existsSync(target) && existing === null) {
      throw new Error(`${rel} is not a valid Aegis fingerprint file; fix or remove it first`)
    }
    const next = existing ? addEntries(existing, [entry]) : buildBaseline([entry], { salt: newSalt(nodeRandom) })
    writeFileAtomic(target, serializeBaseline(next), 0o644, [root])
    this.cache.delete(target)
  }

  private load(file: string): Baseline | null {
    let mtimeMs: number
    try {
      mtimeMs = fs.statSync(file).mtimeMs
    } catch {
      this.cache.delete(file)
      return null
    }
    const hit = this.cache.get(file)
    if (hit && hit.mtimeMs === mtimeMs) return hit.value
    let value: Baseline | null = null
    try {
      value = parseBaseline(JSON.parse(fs.readFileSync(file, 'utf8')))
      this.warned.delete(file)
    } catch (err) {
      if (!this.warned.has(file)) {
        this.warned.add(file)
        const name = file.endsWith(BASELINE_FILE) ? BASELINE_FILE : '.aegis/allowlist.json'
        this.warn(`Ignoring ${name}: it is not a valid Aegis fingerprint file (details in the Aegis log).`, safe((err as Error).message))
      }
    }
    this.cache.set(file, { mtimeMs, value })
    return value
  }
}

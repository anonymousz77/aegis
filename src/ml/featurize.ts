/**
 * Feature extraction service for the Python training pipeline (ADR-0002).
 *
 *   node out/ml/featurize.cjs schema
 *     → {"version": N, "names": [...]}
 *
 *   node out/ml/featurize.cjs files [--tokens] [--negatives-only | --positives-only] < records.jsonl > candidates.jsonl
 *     input  per line: {"id", "path", "text", "positives": [{"start","end","family","format"}]}
 *     output per line:
 *       {"kind":"cand","id","start","end","origin","label","family","format","rule","s1","pfx","x":[...]}
 *       {"kind":"miss","id","start","end","family","format","rule","s1"}
 *         (a positive the candidate extractor did not propose)
 *       {"kind":"done","id"}   (after every input record)
 *
 *   rule  1 if a stage-1 vendor rule matches an overlapping span
 *   s1    highest severity rank (0 low, 1 medium, 2 high) of the stage-1
 *         findings overlapping the span, or -1 when stage-1 reports nothing;
 *         this is the "stage-1 alone" baseline the evaluation compares to
 *   pfx   the first 4 characters of the token; used only by the
 *         vendor-identity ablation, never by the shipped model
 *   tok   the candidate text (only with --tokens; datasets stay outside the repo)
 *
 * `--negatives-only` drops candidates that overlap a positive, `--positives-only`
 * drops candidates that do not (injected records reuse real OSS files whose
 * negatives are already mined from the clean copy).
 *
 * The extractor, the features and the stage-1 scanner are the exact modules
 * the extension ships.
 */
import * as readline from 'node:readline'
import { extractCandidates } from '../core/secrets/candidates'
import { featurize, FEATURE_NAMES, FEATURE_SCHEMA_VERSION } from '../core/secrets/features'
import { scan, SEVERITY_RANK } from '../core/secrets/pipeline'
import { SECRET_RULES, URL_PASSWORD_RULE } from '../core/secrets/rules'

interface Positive {
  start: number
  end: number
  family: string
  format?: string
}

export interface FileRecord {
  id: string
  path: string
  text: string
  positives?: Positive[]
}

export interface ProcessOptions {
  tokens?: boolean
  keep?: 'all' | 'negatives' | 'positives'
}

/** Spans that are reported whatever the model says. Passwords in URLs are not among them (ADR-0001). */
export function ruleSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  for (const rule of SECRET_RULES) {
    if (rule.id === URL_PASSWORD_RULE) continue
    const re = new RegExp(rule.regex.source, rule.regex.flags)
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) {
      spans.push([m.index, m.index + m[0].length])
      if (m[0].length === 0) re.lastIndex++
    }
  }
  return spans
}

const overlaps = (a0: number, a1: number, b0: number, b1: number): boolean => a0 < b1 && b0 < a1

export function processRecord(rec: FileRecord, opts: ProcessOptions = {}): string[] {
  const keep = opts.keep ?? 'all'
  const out: string[] = []
  const candidates = extractCandidates(rec.text)
  const vectors = featurize(rec.text, rec.path, candidates)
  const rules = ruleSpans(rec.text)
  const stage1 = scan(rec.text, { filePath: rec.path })
  const positives = rec.positives ?? []
  const matched = new Set<number>()

  const ruleAt = (s: number, e: number): number => (rules.some(([rs, re]) => overlaps(s, e, rs, re)) ? 1 : 0)
  const stage1At = (s: number, e: number): number => {
    let best = -1
    for (const f of stage1) {
      if (overlaps(s, e, f.startOffset, f.endOffset)) best = Math.max(best, SEVERITY_RANK[f.severity])
    }
    return best
  }

  candidates.forEach((c, i) => {
    const pi = positives.findIndex((p) => overlaps(c.start, c.end, p.start, p.end))
    if (pi >= 0) matched.add(pi)
    if (keep === 'negatives' && pi >= 0) return
    if (keep === 'positives' && pi < 0) return
    const row: Record<string, unknown> = {
      kind: 'cand',
      id: rec.id,
      start: c.start,
      end: c.end,
      origin: c.origin,
      label: pi >= 0 ? 1 : 0,
      family: pi >= 0 ? positives[pi].family : null,
      format: pi >= 0 ? (positives[pi].format ?? null) : null,
      rule: ruleAt(c.start, c.end),
      s1: stage1At(c.start, c.end),
      pfx: c.token.slice(0, 4),
      x: vectors[i],
    }
    if (opts.tokens) row.tok = c.token
    out.push(JSON.stringify(row))
  })
  if (keep !== 'negatives') {
    positives.forEach((p, i) => {
      if (matched.has(i)) return
      out.push(
        JSON.stringify({
          kind: 'miss',
          id: rec.id,
          start: p.start,
          end: p.end,
          family: p.family,
          format: p.format ?? null,
          rule: ruleAt(p.start, p.end),
          s1: stage1At(p.start, p.end),
        })
      )
    })
  }
  return out
}

export function parseArgs(argv: readonly string[]): { mode: string | undefined; opts: ProcessOptions } {
  const mode = argv[0]
  const flags = new Set(argv.slice(1))
  const known = new Set(['--tokens', '--negatives-only', '--positives-only'])
  for (const f of flags) if (!known.has(f)) throw new Error(`unknown flag ${f}`)
  if (flags.has('--negatives-only') && flags.has('--positives-only')) {
    throw new Error('--negatives-only and --positives-only are mutually exclusive')
  }
  const keep = flags.has('--negatives-only') ? 'negatives' : flags.has('--positives-only') ? 'positives' : 'all'
  return { mode, opts: { tokens: flags.has('--tokens'), keep } }
}

async function main(): Promise<void> {
  const { mode, opts } = parseArgs(process.argv.slice(2))
  if (mode === 'schema') {
    process.stdout.write(JSON.stringify({ version: FEATURE_SCHEMA_VERSION, names: FEATURE_NAMES }) + '\n')
    return
  }
  if (mode !== 'files') {
    process.stderr.write('usage: featurize.cjs schema | files [--tokens] [--negatives-only|--positives-only] < records.jsonl\n')
    process.exit(2)
  }
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.trim()) continue
    const rec = JSON.parse(line) as FileRecord
    const lines = processRecord(rec, opts)
    // A marker per record lets a streaming caller pair outputs with inputs.
    lines.push(JSON.stringify({ kind: 'done', id: rec.id }))
    if (!process.stdout.write(lines.join('\n') + '\n')) {
      await new Promise((r) => process.stdout.once('drain', r))
    }
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    process.stderr.write(String(err instanceof Error ? err.stack : err) + '\n')
    process.exit(1)
  })
}

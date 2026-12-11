/**
 * Feature extraction service for the Python training pipeline (ADR-0002).
 *
 *   node out/ml/featurize.cjs schema
 *     → {"version": N, "names": [...]}
 *
 *   node out/ml/featurize.cjs files < records.jsonl > candidates.jsonl
 *     input  per line: {"id", "path", "text", "positives": [{"start","end","family"}]}
 *     output per line: {"kind":"cand","id","start","end","origin","label","family","rule","x":[...]}
 *                      {"kind":"miss","id","start","end","family"}   (positive the extractor did not propose)
 *
 * The extractor and the features are the exact modules the extension ships.
 */
import * as readline from 'node:readline'
import { extractCandidates } from '../core/secrets/candidates'
import { featurize, FEATURE_NAMES, FEATURE_SCHEMA_VERSION } from '../core/secrets/features'
import { SECRET_RULES } from '../core/secrets/rules'

interface Positive {
  start: number
  end: number
  family: string
}

interface FileRecord {
  id: string
  path: string
  text: string
  positives?: Positive[]
}

export function ruleSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  for (const rule of SECRET_RULES) {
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

export function processRecord(rec: FileRecord): string[] {
  const out: string[] = []
  const candidates = extractCandidates(rec.text)
  const vectors = featurize(rec.text, rec.path, candidates)
  const rules = ruleSpans(rec.text)
  const positives = rec.positives ?? []
  const matched = new Set<number>()
  candidates.forEach((c, i) => {
    const pi = positives.findIndex((p) => overlaps(c.start, c.end, p.start, p.end))
    if (pi >= 0) matched.add(pi)
    out.push(
      JSON.stringify({
        kind: 'cand',
        id: rec.id,
        start: c.start,
        end: c.end,
        origin: c.origin,
        label: pi >= 0 ? 1 : 0,
        family: pi >= 0 ? positives[pi].family : null,
        rule: rules.some(([s, e]) => overlaps(c.start, c.end, s, e)) ? 1 : 0,
        x: vectors[i].map((v) => Math.round(v * 1e6) / 1e6),
      })
    )
  })
  positives.forEach((p, i) => {
    if (!matched.has(i)) out.push(JSON.stringify({ kind: 'miss', id: rec.id, start: p.start, end: p.end, family: p.family }))
  })
  return out
}

async function main(): Promise<void> {
  const mode = process.argv[2]
  if (mode === 'schema') {
    process.stdout.write(JSON.stringify({ version: FEATURE_SCHEMA_VERSION, names: FEATURE_NAMES }) + '\n')
    return
  }
  if (mode !== 'files') {
    process.stderr.write('usage: featurize.cjs schema | files < records.jsonl\n')
    process.exit(2)
  }
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.trim()) continue
    const lines = processRecord(JSON.parse(line) as FileRecord)
    if (lines.length && !process.stdout.write(lines.join('\n') + '\n')) {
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

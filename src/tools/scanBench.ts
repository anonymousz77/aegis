/**
 * Speed of secret scanning against the budgets in docs/DESIGN.md.
 *
 *   node out/tools/scan-bench.cjs --root <checkout> --out scan.json
 *
 * Every file of a real checkout is scanned the way the extension does it on
 * save. CI runs this (.github/workflows/scan-bench.yml); laptops throttle.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parseArgs } from 'node:util'
import { extractCandidates } from '../core/secrets/candidates'
import { FEATURE_COUNT, featurize } from '../core/secrets/features'
import { scan } from '../core/secrets/pipeline'
import { scanWithStage2 } from '../core/secrets/stage2'
import { decodeText } from '../runtime/fsutil'
import { loadStage2, type OrtBackend } from '../runtime/stage2Loader'

const MAX_FILE_SIZE = 1024 * 1024
const ON_SAVE_LINES = [300, 500] as const
const BATCH = 64

const round = (x: number, digits = 2): number => Number(x.toFixed(digits))
const spread = (ms: readonly number[]): Record<string, number> => {
  const s = [...ms].sort((a, b) => a - b)
  const at = (q: number): number => round(s[Math.min(s.length - 1, Math.floor(q * s.length))])
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: round(s[s.length - 1]) }
}

interface Source {
  file: string
  text: string
  lines: number
}

function sources(root: string): Source[] {
  const out: Source[] = []
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name)
    const rel = path.relative(root, full).replaceAll(path.sep, '/')
    if (!entry.isFile() || rel.startsWith('.git/') || fs.statSync(full).size > MAX_FILE_SIZE) continue
    const text = decodeText(fs.readFileSync(full), MAX_FILE_SIZE)
    if (text) out.push({ file: rel, text, lines: text.split('\n').length })
  }
  return out.sort((a, b) => (a.file < b.file ? -1 : 1))
}

async function each(files: readonly Source[], run: (s: Source) => unknown): Promise<number[]> {
  const times: number[] = []
  for (const s of files) {
    const started = performance.now()
    await run(s)
    times.push(performance.now() - started)
  }
  return times
}

const total = (ms: readonly number[]): number => ms.reduce((a, b) => a + b, 0)

async function main(): Promise<void> {
  const { values: a } = parseArgs({
    options: { root: { type: 'string' }, out: { type: 'string' }, models: { type: 'string', default: 'models' } },
  })
  if (!a.root) throw new Error('usage: scan-bench --root <checkout> [--models <folder>] [--out <file>]')
  const files = sources(a.root)
  const saved = files.filter((s) => s.lines >= ON_SAVE_LINES[0] && s.lines <= ON_SAVE_LINES[1])
  if (saved.length === 0) throw new Error(`no file with ${ON_SAVE_LINES.join(' to ')} lines under ${a.root}`)

  // Real feature rows, so the trees take the paths they take in use.
  const rows: number[][] = []
  for (const s of files) {
    if (rows.length >= BATCH * 50) break
    rows.push(...featurize(s.text, s.file, extractCandidates(s.text)))
  }
  const batches = Array.from({ length: Math.floor(rows.length / BATCH) }, (_, i) =>
    Float32Array.from(rows.slice(i * BATCH, (i + 1) * BATCH).flat())
  )
  if (batches.length === 0) throw new Error(`fewer than ${BATCH} candidates under ${a.root}`)

  const stage2: Record<string, unknown> = {}
  const onSave: Record<string, unknown> = {}
  const workspace: Record<string, unknown> = {}
  const rate = (ms: readonly number[]): number => round(ms.length / (total(ms) / 1000), 0)

  const stage1 = (s: Source): unknown => scan(s.text, { filePath: s.file })
  await each(saved.slice(0, 200), stage1) // warm up
  onSave.stage1_ms = spread(await each(saved, stage1))
  workspace.stage1_files_per_s = rate(await each(files, stage1))

  for (const backend of ['native', 'wasm'] as const satisfies readonly OrtBackend[]) {
    const model = await loadStage2({ modelDir: a.models, expectedSha256: null, backends: [backend] })
    const infer: number[] = []
    for (let i = 0; i < 2200; i++) {
      const started = performance.now()
      await model.scorer.scoreRaw(batches[i % batches.length], BATCH)
      if (i >= 200) infer.push(performance.now() - started)
    }
    stage2[`${backend}_batch_of_${BATCH}_ms`] = spread(infer)
    const both = (s: Source): unknown => scanWithStage2(s.text, { filePath: s.file }, model)
    await each(saved.slice(0, 200), both)
    onSave[`both_stages_${backend}_ms`] = spread(await each(saved, both))
    workspace[`both_stages_${backend}_files_per_s`] = rate(await each(files, both))
    await model.dispose()
  }

  const report = {
    machine: { cpu: os.cpus()[0]?.model, threads: os.cpus().length, node: process.version, os: process.platform },
    corpus: { files: files.length, lines: files.reduce((n, s) => n + s.lines, 0), megabytes: round(files.reduce((n, s) => n + s.text.length, 0) / 1e6, 1) },
    features: FEATURE_COUNT,
    stage2_inference: stage2,
    scan_on_save: { files: saved.length, lines_per_file: ON_SAVE_LINES.join(' to '), ...onSave },
    workspace_scan_one_thread: workspace,
  }
  const json = JSON.stringify(report, null, 2) + '\n'
  process.stdout.write(json)
  if (a.out) fs.writeFileSync(a.out, json)
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
  process.exit(1)
})

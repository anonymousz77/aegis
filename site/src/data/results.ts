/**
 * The figures on the start page, read from the committed results of the
 * repository when the site is built. A missing file stops the build: the page
 * never shows a number that has no file behind it.
 */
import fs from 'node:fs'
import path from 'node:path'

// Astro runs the build from the site folder.
const RESULTS = path.resolve(process.cwd(), '..', 'docs', 'results')
const text = (file: string): string => fs.readFileSync(path.join(RESULTS, file), 'utf8')
const json = <T>(file: string): T => JSON.parse(text(file)) as T

/** How many properties of a string and its surroundings the shipped model looks at. */
export const properties = json<{ feature_names: string[] }>('../../models/stage2.meta.json').feature_names.length

function csv(file: string): Array<Record<string, string>> {
  const [head, ...rows] = text(file).trim().split(/\r?\n/).map((line) => line.split(','))
  return rows.map((row) => Object.fromEntries(head.map((name, i) => [name, row[i]])))
}

export interface Scanner {
  id: string
  name: string
  version: string
  /** Percent of the generated credentials that were reported. */
  found: number
  /** The same for credentials of invented vendors, which no rule can name. */
  foundUnknown: number
  /** Clean files with at least one report, per 1,000. */
  alarms: number
}

const NAMES: Record<string, string> = { aegis: 'Aegis', gitleaks: 'gitleaks', trufflehog: 'TruffleHog', 'detect-secrets': 'detect-secrets' }
const versions = json<Record<string, string>>('benchmark/versions.json')

export const corpus = json<{ secrets: number; clean_files: number }>('benchmark/corpus.json')
export const scanners: Scanner[] = csv('benchmark/summary.csv')
  .filter((row) => row.tool in NAMES)
  .map((row) => ({
    id: row.tool,
    name: NAMES[row.tool],
    version: versions[row.tool],
    found: 100 * Number(row.recall),
    foundUnknown: 100 * Number(row.novel_vendor_recall),
    alarms: Number(row.clean_files_with_alarm_per_1k),
  }))
  .sort((a, b) => Number(b.id === 'aegis') - Number(a.id === 'aegis') || a.alarms - b.alarms)

type Quality = { 'recall@10': number; 'mrr@10': number }
const search = json<{ questions: number; overall: Record<'keyword' | 'vector' | 'hybrid', Quality> }>('search/test-128.json')
export const questions = search.questions
// Shares found, so rounded down (see rounding.ts).
export const inFirstTen = {
  keyword: Math.floor(100 * search.overall.keyword['recall@10'] + 1e-9),
  both: Math.floor(100 * search.overall.hybrid['recall@10'] + 1e-9),
}

/* ---------------------------------------------------------------- the results page */

/** Every row of the scanner comparison, including Aegis without its model. */
export interface BenchRow {
  id: string
  name: string
  found: number
  foundUnknown: number
  alarms: number
  alarmFiles: number
  precision: number
  f1: number
}
const BENCH_NAMES: Record<string, string> = {
  aegis: 'Aegis',
  'aegis-high-severity': 'Aegis, high severity only',
  'aegis-rules-and-entropy': 'Aegis without the model',
  gitleaks: 'gitleaks',
  trufflehog: 'TruffleHog',
  'detect-secrets': 'detect-secrets',
}
export const bench: BenchRow[] = csv('benchmark/summary.csv')
  .filter((row) => row.tool in BENCH_NAMES)
  .map((row) => ({
    id: row.tool,
    name: BENCH_NAMES[row.tool],
    found: 100 * Number(row.recall),
    foundUnknown: 100 * Number(row.novel_vendor_recall),
    alarms: Number(row.clean_files_with_alarm_per_1k),
    alarmFiles: Number(row.clean_files_with_alarm),
    precision: 100 * Number(row.precision),
    f1: 100 * Number(row.f1),
  }))
  .sort((a, b) => Object.keys(BENCH_NAMES).indexOf(a.id) - Object.keys(BENCH_NAMES).indexOf(b.id))
export const benchVersions = versions

interface Split {
  secret_level: { secrets: number; recall_end_to_end: number; detected_end_to_end: number }
  secret_level_high: { recall_end_to_end: number }
  clean_files: {
    files: number
    model_at_tau: { files_with_fp: number; files_with_fp_per_1k: number }
    model_at_tau_high: { files_with_fp: number; files_with_fp_per_1k: number }
    stage1_alone: { files_with_fp: number; files_with_fp_per_1k: number }
  }
  stage1_alone: { recall_secrets: number }
  novel_vendors: { secrets: number; recall_model: number }
}
const metrics = json<{
  operating_point: { budget_clean_files_per_1k: number; budget_clean_files_per_1k_high: number }
  selection: { shipped: string }
  in_distribution: Record<string, Split>
}>('stage2/metrics.json')
const shipped = metrics.in_distribution[metrics.selection.shipped]
const stage2Readme = text('stage2/README.md')
const testRepos = Number(/The (\d+) test repositories were scored once/.exec(stage2Readme)?.[1])
const recallTarget = Number(/^\| Credentials found \|[^\n]*\| (\d+)% \|$/m.exec(stage2Readme)?.[1])
if (!shipped || !testRepos || !recallTarget) throw new Error('stage2 results: the shipped model, the number of test repositories or the recall target is missing')

/** The one-time result on the test repositories, next to the targets set before it. */
export const heldOut = {
  repositories: testRepos,
  secrets: shipped.secret_level.secrets,
  cleanFiles: shipped.clean_files.files,
  found: 100 * shipped.secret_level.recall_end_to_end,
  foundStage1: 100 * shipped.stage1_alone.recall_secrets,
  foundHigh: 100 * shipped.secret_level_high.recall_end_to_end,
  alarms: shipped.clean_files.model_at_tau.files_with_fp_per_1k,
  alarmFiles: shipped.clean_files.model_at_tau.files_with_fp,
  alarmsHigh: shipped.clean_files.model_at_tau_high.files_with_fp_per_1k,
  alarmFilesHigh: shipped.clean_files.model_at_tau_high.files_with_fp,
  alarmsStage1: shipped.clean_files.stage1_alone.files_with_fp_per_1k,
  alarmFilesStage1: shipped.clean_files.stage1_alone.files_with_fp,
  targetFound: recallTarget,
  targetAlarms: metrics.operating_point.budget_clean_files_per_1k,
  targetAlarmsHigh: metrics.operating_point.budget_clean_files_per_1k_high,
  inventedVendors: shipped.novel_vendors.secrets,
  inventedFound: 100 * shipped.novel_vendors.recall_model,
}

const FAMILIES: Record<string, string> = {
  ai: 'AI providers',
  aws: 'AWS',
  chat: 'Chat',
  devops: 'DevOps',
  google: 'Google',
  messaging: 'Messaging',
  payments: 'Payments',
  vcs: 'Version control',
  generic: 'Generic: passwords, passphrases, framework keys',
}
const variant = metrics.selection.shipped.split('/')
const lofo = new Map(
  csv('stage2/lofo.csv')
    .filter((r) => r.split === 'test' && r.variant === variant[0] && r.kind === variant[1])
    .map((r) => [r.family, 100 * Number(r.recall_lofo)]),
)
/** Per credential family: found by the shipped model, found when the family was left out of training, and by stage 1 alone. */
export const families = csv('stage2/per_family_recall.csv').map((r) => {
  const asNew = lofo.get(r.family)
  if (asNew === undefined || !(r.family in FAMILIES)) throw new Error(`stage2 results: no leave-one-family-out row for ${r.family}`)
  return { id: r.family, name: FAMILIES[r.family], secrets: Number(r.secrets), found: 100 * Number(r.recall_end_to_end), asNew, stage1: 100 * Number(r.recall_stage1_alone) }
})

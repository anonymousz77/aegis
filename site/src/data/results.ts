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
export const inFirstTen = {
  keyword: Math.round(100 * search.overall.keyword['recall@10']),
  both: Math.round(100 * search.overall.hybrid['recall@10']),
}

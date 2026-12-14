/**
 * npm run lighthouse: fails when a page scores below 95 in a Lighthouse category, or shows its main content later than 2.5 s.
 *
 * Lighthouse asks for robots.txt from inside the page, and the page's policy (connect-src 'none') refuses that like any other
 * request. This costs 8 points of SEO although the file is valid (a test reads it), so `seo_without_robots` leaves the check out.
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const VERSION = '13.8.0'
const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(SITE, 'lighthouse')
const base = process.env.LIGHTHOUSE_URL ?? 'http://localhost:4313'
const pages = { start: '/', docs: '/docs/command-line' }
const MIN = 0.95
const MAX_LCP_MS = 2500

const server = process.env.LIGHTHOUSE_URL ? null : spawn(process.execPath, [path.join(SITE, 'scripts', 'serve.mjs')], { env: { ...process.env, PORT: '4313' } })
if (server) await new Promise((ready) => server.stdout.once('data', ready))
fs.mkdirSync(OUT, { recursive: true })

const summary = []
let failed = false
try {
  for (const [name, url] of Object.entries(pages)) {
    for (const device of ['mobile', 'desktop']) {
      const file = path.join(OUT, `${name}-${device}.json`)
      const args = [process.env.npm_execpath, 'exec', '--yes', `lighthouse@${VERSION}`, '--', base + url, '--quiet', '--only-categories=performance,accessibility,best-practices,seo', '--output=json', `--output-path=${file}`, '--no-enable-error-reporting', '--chrome-flags=--headless=new --no-sandbox']
      if (device === 'desktop') args.push('--preset=desktop')
      execFileSync(process.execPath, args, { stdio: 'inherit', env: { ...process.env, CHROME_PATH: chromium.executablePath() } })
      const report = JSON.parse(fs.readFileSync(file, 'utf8'))
      const scores = Object.fromEntries(Object.values(report.categories).map((c) => [c.id, c.score]))
      const blocked = /CSP violation/.test(report.audits['robots-txt'].explanation ?? '')
      const counted = report.categories.seo.auditRefs.filter((a) => a.weight > 0 && report.audits[a.id].score !== null && !(blocked && a.id === 'robots-txt'))
      const total = (of) => counted.reduce((sum, a) => sum + a.weight * of(a), 0)
      scores.seo_without_robots = Number((total((a) => report.audits[a.id].score) / total(() => 1)).toFixed(2))
      const lcp = Math.round(report.audits['largest-contentful-paint'].numericValue)
      summary.push({ page: url, device, ...scores, lcp_ms: lcp, cls: Number(report.audits['cumulative-layout-shift'].numericValue.toFixed(3)) })
      if (Object.entries(scores).some(([id, s]) => id !== 'seo' && s < MIN) || lcp > MAX_LCP_MS) failed = true
    }
  }
} finally {
  server?.kill()
}
fs.writeFileSync(path.join(OUT, 'summary.json'), `${JSON.stringify({ lighthouse: VERSION, results: summary }, null, 2)}\n`)
console.table(summary)
process.exit(failed ? 1 : 0)

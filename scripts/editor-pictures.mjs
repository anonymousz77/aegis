/**
 * Takes the README's pictures in a real VS Code with the packaged extension.
 *
 *   node scripts/editor-pictures.mjs dist/aegis-linux-x64-1.0.2.vsix docs/media
 *
 * The folder it opens is this repository's own source plus one made-up file
 * whose credentials are put together here, so that none is ever committed.
 * Writes findings.png, fix.png, search.png and search-view.png (the view alone),
 * and frames/ for the animation.
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium } from '@playwright/test'
import { downloadAndUnzipVSCode, runVSCodeCommand } from '@vscode/test-electron'

const [vsix, out] = process.argv.slice(2).map((p) => path.resolve(p))
if (!vsix || !out) throw new Error('usage: node scripts/editor-pictures.mjs <file.vsix> <output folder>')
const PORT = 9333
const SIZE = { width: 1280, height: 760 }

const temp = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'aegis-'))
const workspace = path.join(temp, 'shop')
fs.cpSync('src', path.join(workspace, 'src'), { recursive: true })
const demo = path.join(workspace, 'checkout.ts')
const made = (...parts) => parts.join('')
fs.writeFileSync(
  demo,
  `import { createClient } from './payments'

// Integrity of the bundled price list, checked at start-up.
export const PRICE_LIST_SHA256 = '${made('9c56cc51b374c3ba', '189210d5b6d4bf57', '790d351c96c47c02', '190ecf1e430635ab')}'
export const RELEASE_COMMIT = '${made('3f786850e387550f', 'dab836ed7e6dc881', 'de23001b')}'

export const payments = createClient({
  merchant: 'b1f7c1de-52c5-4a3f-9d0e-6a2f8f2f9d11',
  region: 'eu-central-1',
  apiKey: '${made('lumen_', 'q7Vh2KxR9d', 'TfW4mYz8Bn', 'C3sLp6Jg0QaE')}',
})

const dbPassword = '${made('tR7#vq', '9!Lm2x', 'Wz4p')}'
const githubToken = '${made('gh', 'p_', 'Zk4Rt9', 'XbQ2mN7', 'wYc5Lp8', 'HdV3sJ6', 'fGa1eT0uK')}'
`
)
execFileSync('git', ['init', '-q'], { cwd: workspace })

const userData = path.join(temp, 'data')
const dirs = [`--user-data-dir=${userData}`, `--extensions-dir=${path.join(temp, 'ext')}`]
fs.mkdirSync(path.join(userData, 'User'), { recursive: true })
fs.writeFileSync(
  path.join(userData, 'User', 'settings.json'),
  JSON.stringify({
    'aegis.search.askBeforeDownload': false, // the download is the one the search view asks about
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'extensions.autoUpdate': false,
    'extensions.ignoreRecommendations': true,
    'security.workspace.trust.enabled': false,
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'chat.commandCenter.enabled': false,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'editor.minimap.enabled': false,
    'editor.fontSize': 14,
    'editor.lineHeight': 1.6,
    'window.commandCenter': false,
    'chat.disableAIFeatures': true,
    'git.enabled': false,
    'typescript.validate.enable': false,
    'git.openRepositoryInParentFolders': 'never',
  })
)

fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(path.join(out, 'frames'), { recursive: true })
const executable = await downloadAndUnzipVSCode('stable')
await runVSCodeCommand(['--install-extension', vsix, '--force', ...dirs])
const code = spawn(executable, [workspace, demo, ...dirs, `--remote-debugging-port=${PORT}`, '--no-sandbox', '--disable-gpu', '--skip-welcome', '--skip-release-notes', '--disable-updates'], { stdio: 'ignore' })

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
let frame = 0
/** One frame of the animation, shown for `seconds`. */
const list = []
async function shoot(page, seconds) {
  const name = `${String(frame++).padStart(3, '0')}.png`
  await page.screenshot({ path: path.join(out, 'frames', name) })
  list.push(`file '${name}'\nduration ${seconds}`)
}

try {
  let browser
  for (let i = 0; !browser; i++) {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => null)
    if (!browser && i > 60) throw new Error('VS Code did not open its debugging port')
    if (!browser) await wait(1000)
  }
  const context = browser.contexts()[0]
  const page = context.pages()[0] ?? (await context.waitForEvent('page'))
  await page.setViewportSize(SIZE)
  const devtools = await context.newCDPSession(page)
  /** A picture with twice the pixels, so that text stays sharp on dense screens. */
  const picture = async (name, clip = { x: 0, y: 0, ...SIZE }) => {
    const { data } = await devtools.send('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 2 } })
    fs.writeFileSync(path.join(out, name), Buffer.from(data, 'base64'))
  }
  const command = async (title) => {
    await page.keyboard.press('F1')
    await page.locator('.quick-input-widget input').first().fill(`>${title}`)
    await page.locator('.quick-input-list .monaco-list-row').first().waitFor()
    await page.keyboard.press('Enter')
  }

  // 1. Findings in an open file: hashes and the merchant ID stay unmarked.
  await page.locator('.view-lines').first().waitFor({ timeout: 60_000 })
  await page.locator('.squiggly-warning, .squiggly-error, .squiggly-info').first().waitFor({ timeout: 60_000 })
  await wait(2500)
  await command('Notifications: Clear All Notifications')
  await command('Problems: Focus on Problems View')
  await wait(1200)
  await picture('findings.png')
  await shoot(page, 3)

  // 2. The quick fix.
  await command('View: Toggle Panel Visibility')
  await page.locator('.view-line', { hasText: 'apiKey' }).click({ position: { x: 170, y: 10 } })
  await wait(400)
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+.' : 'Control+.')
  await page.locator('.action-widget').first().waitFor()
  await wait(600)
  await picture('fix.png')
  await shoot(page, 3)
  await page.getByText(/environment variable/i).first().click()
  await wait(2500)
  await shoot(page, 3)

  // 3. Search by meaning, after the one download.
  await command('Aegis: Download Search Model')
  await page.getByText(/model/i).first().waitFor()
  await wait(45_000)
  await command('Notifications: Clear All Notifications')
  await command('Aegis: Semantic Search')
  let view
  for (let i = 0; !view && i < 120; i++) {
    for (const f of page.frames()) if ((await f.locator('#query').count().catch(() => 0)) > 0) view = f
    if (!view) await wait(1000)
  }
  if (!view) throw new Error('the search view did not open')
  // Wide enough for the whole question.
  const side = await page.locator('.part.sidebar').boundingBox()
  const edge = side.x + side.width
  await page.mouse.move(edge, 400)
  await page.mouse.down()
  await page.mouse.move(edge + 60, 400, { steps: 5 })
  await page.mouse.move(470, 400, { steps: 5 })
  await page.mouse.up()
  await page.mouse.move(900, 400) // or the edge stays highlighted
  const query = view.locator('#query')
  await wait(60_000) // the index is built in the background
  await query.click()
  for (const part of ['refuse', ' network requests', ' to unknown', ' hosts']) {
    await query.pressSequentially(part, { delay: 30 })
    await wait(350)
    await shoot(page, 0.4)
  }
  await view.locator('#results [role=option]').first().waitFor({ timeout: 60_000 })
  await wait(1500)
  await shoot(page, 2)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await wait(1500)
  await picture('search.png')
  // The view alone, for narrow screens.
  const { x, y, width, height } = await page.locator('.part.sidebar').boundingBox()
  await picture('search-view.png', { x, y, width, height: Math.min(height, 560) })
  await shoot(page, 4)
  list.push(list.at(-1).split('\n')[0]) // the concat format repeats the last file
  fs.writeFileSync(path.join(out, 'frames', 'list.txt'), `${list.join('\n')}\n`)
} catch (e) {
  const page = (await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => null))?.contexts()[0]?.pages()[0]
  await page?.screenshot({ path: path.join(out, 'failed.png') }).catch(() => {})
  throw e
} finally {
  code.kill()
  await wait(2000)
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}
process.exit(0)

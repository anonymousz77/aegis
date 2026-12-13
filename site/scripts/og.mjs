/**
 * Draws the picture that link previews show: the built start page at 1200 x 630
 * without navigation and buttons, with the product's name on it. Run it after
 * `npm run build` whenever the headline changes; a test compares the two.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const size = { width: 1200, height: 630 }
process.env.PORT ??= '4312'
await import('./serve.mjs')

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: size, reducedMotion: 'reduce', bypassCSP: true })
await page.goto(`http://localhost:${process.env.PORT}/`)
const headline = (await page.locator('h1 span').allTextContents()).join(' ')
await page.addStyleTag({
  content: `
    .skip, .actions, .hero .note { display: none }
    .hero { height: 630px; overflow: hidden; padding: 38px 60px 0 }
    .top { display: block; padding: 0; margin: 0 0 14px }
    .top a { display: none }
    .top::before { content: 'Aegis'; font: 600 34px/1 var(--text) }
    .hero h1 { font-size: 118px }
    .hero .offer { display: block; margin: 14px 0 26px }
    .hero .lead { font-size: 25px; max-width: none }
    .needle { grid-template-columns: repeat(7, 1fr); margin-inline: -60px; padding-inline: 55px }`,
})
await page.evaluate(() => document.fonts.ready)
await page.screenshot({ path: path.join(SITE, 'public', 'og.png') })
fs.writeFileSync(path.join(SITE, 'src', 'data', 'og.json'), `${JSON.stringify({ ...size, headline }, null, 2)}\n`)
await browser.close()
process.exit(0)

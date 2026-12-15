/**
 * Renders the stills of the deck that browsers which cannot draw it are shown: each of the four steps,
 * in the day and the night colours, as transparent WebP in public/deck. Run against the built site
 * served locally (npm run build, then node scripts/serve.mjs), on a computer that can draw:
 *   node scripts/deck-stills.mjs [http://localhost:4311]
 */
import { chromium } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE = process.argv[2] ?? 'http://localhost:4311'
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'deck')
fs.mkdirSync(OUT, { recursive: true })

const browser = await chromium.launch()
// The page is drawn as on a wide screen; only the deck is kept, without the paper behind it.
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: 'reduce', bypassCSP: true })
const encoder = await context.newPage()
for (const theme of ['light', 'dark']) {
  const page = await context.newPage()
  await page.addInitScript((t) => localStorage.setItem('aegis-theme', t), theme)
  await page.goto(`${BASE}/`)
  await page.locator('#deck3d canvas.drawn').waitFor({ timeout: 30_000 })
  await page.addStyleTag({ content: 'html, body, .sheet, .hero, .opening, .deck3d, .stage { background: transparent !important }' })
  for (const step of [0, 1, 2, 3]) {
    await page.locator(`#deck3d [data-step="${step}"]`).click()
    await page.waitForTimeout(1500)
    const png = await page.locator('#deck3d .stage').screenshot({ omitBackground: true })
    const webp = await encoder.evaluate(async (b64) => {
      const img = new Image()
      img.src = `data:image/png;base64,${b64}`
      await img.decode()
      const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height })
      canvas.getContext('2d').drawImage(img, 0, 0)
      return canvas.toDataURL('image/webp', 0.88).split(',')[1]
    }, png.toString('base64'))
    const file = path.join(OUT, `still-${step}-${theme}.webp`)
    fs.writeFileSync(file, Buffer.from(webp, 'base64'))
    console.log(path.relative(process.cwd(), file), `${Math.round(fs.statSync(file).size / 1024)} KB`)
  }
  await page.close()
}
await browser.close()

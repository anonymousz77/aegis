import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { fine, pct, per1k, up } from '../src/data/rounding'

const WIDTHS = [375, 768, 1440]

for (const width of WIDTHS) {
  test(`start page at ${width} px: no overflow, no accessibility violation`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const errors: string[] = []
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
    await page.goto('/')
    await page.waitForTimeout(4200) // the deck has punched and sorted its cards
    await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished)))
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
    await page.screenshot({ path: `shots/top-${width}.png` })
    await page.screenshot({ path: `shots/full-${width}.png`, fullPage: true })
    const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' ')}`)).toEqual([])
    expect(errors).toEqual([])
  })
}

test('the scanner runs in the page and the pasted text goes nowhere', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Sort the strings' }).click()
  await expect(page.getByRole('status')).toContainText('like a key', { timeout: 45_000 })
  const requests: string[] = []
  page.on('request', (r) => requests.push(r.url()))
  const value = ['gh', 'p_', 'Zk4Rt9', 'XbQ2mN7', 'wYc5Lp8', 'HdV3sJ6', 'fGa1eT0uKi'].join('')
  await page.getByLabel('Your text').fill(`const token = '${value}'\n<img src=x onerror=alert(1)>\n`)
  await page.getByRole('button', { name: 'Sort the strings' }).click()
  await expect(page.locator('#demo .falls')).toHaveCount(1)
  await expect(page.getByRole('status')).toHaveText('1 string looks like a key. 1 is.')
  expect(await page.locator('#demo .needle').textContent()).not.toContain(value)
  await page.screenshot({ path: 'shots/demo.png' })

  // A short password in a URL shows nothing of itself.
  await page.getByLabel('Your text').fill(`db = "postgres://app:${['q7', 'zk4p9w'].join('')}@db.acme-corp.io/app"`)
  await page.getByRole('button', { name: 'Sort the strings' }).click()
  await expect(page.locator('#demo .token').first()).toHaveText('•'.repeat(8))

  // More than fits: the one that matters is shown, and the rest is mentioned.
  const many = Array.from({ length: 2300 }, (_, i) => `id${i} = "${String(i).padStart(4, '0')}f3a9-checkout-form"`).join('\n')
  await page.getByLabel('Your text').fill(`${many}\nconst token = '${value}'`)
  await page.getByRole('button', { name: 'Sort the strings' }).click()
  await expect(page.getByRole('status')).toContainText('The cards show 200 of them.')
  await expect(page.getByRole('status')).toContainText('over the limit and not checked')
  await expect(page.locator('#demo .falls').first()).toContainText('Credential')
  expect(requests).toEqual([])

  // The demo has added a second policy, which forbids everything and has no rule of its own for connections.
  await page.getByRole('button', { name: 'Try to send a message' }).click()
  await expect(page.locator('#refusals li')).toHaveText([/refused by the browser \((connect|default)-src 'none'\)/, /refused by the browser \((connect|default)-src 'none'\)/])
})

test('once the scanner is here the page cannot load anything, not even its own pictures', async ({ page, request }) => {
  await page.goto('/')
  const attempt = (url: string) =>
    page.evaluate(
      (src) =>
        new Promise<string>((done) => {
          document.addEventListener('securitypolicyviolation', (e) => done(`refused by ${e.effectiveDirective}`), { once: true })
          const img = new Image()
          img.onload = () => done('loaded')
          img.src = src
        }),
      url
    )
  expect((await request.get('/favicon.svg')).status()).toBe(200)
  expect(await attempt('/favicon.svg?before')).toBe('loaded')
  await page.getByRole('button', { name: 'Sort the strings' }).click()
  await expect(page.getByRole('status')).toContainText('like a key', { timeout: 45_000 })
  expect(await attempt('/favicon.svg?text')).toBe('refused by img-src')
  expect(await attempt('https://example.com/a.png?text')).toBe('refused by img-src')
  // The picture further down, which loads late, is still there.
  expect(await page.locator('.editor img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
  await page.getByRole('button', { name: 'Try to send a message' }).click()
  await expect(page.locator('#refusals li')).toHaveText([/another site: refused by the browser/, /this site: refused by the browser/])
})

test('the browser refuses to send to this site and to others', async ({ page }) => {
  const requests: string[] = []
  await page.goto('/')
  page.on('request', (r) => r.method() === 'POST' && requests.push(r.url()))
  await page.getByRole('button', { name: 'Try to send a message' }).click()
  await expect(page.locator('#refusals li')).toHaveText([/another site: refused by the browser \(connect-src 'none'\)/, /this site: refused by the browser \(connect-src 'none'\)/])
})

test('link previews show the picture of the current headline', async ({ page, request }) => {
  await page.goto('/')
  const headline = (await page.locator('h1 span').allTextContents()).join(' ')
  const meta = (name: string) => page.locator(`meta[property="${name}"]`).getAttribute('content')
  expect(await meta('og:image:alt')).toContain(headline) // after a change: npm run build && npm run og && npm run build
  const picture = await (await request.get(new URL((await meta('og:image')) ?? '').pathname)).body()
  expect([picture.readUInt32BE(16), picture.readUInt32BE(20)].map(String)).toEqual([await meta('og:image:width'), await meta('og:image:height')])
})

test('search engines may read everything and find the map of the site', async ({ request }) => {
  const robots = await (await request.get('/robots.txt')).text()
  expect(robots).toMatch(/^User-agent: \*\nAllow: \/$/m)
  const map = new URL(/^Sitemap: (\S+)$/m.exec(robots)?.[1] ?? '').pathname
  expect(await (await request.get(map)).text()).toContain('<sitemapindex')
})

test('an unknown address gets the 404 page', async ({ page }) => {
  const response = await page.goto('/nothing-here')
  expect(response?.status()).toBe(404)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('No card at this address')
})

test('every documentation page fits a phone, is accessible and has working links', async ({ page, request }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/docs/install')
  const pages = await page.locator('.contents a').evaluateAll((links) => links.map((a) => (a as HTMLAnchorElement).href))
  expect(pages.length).toBeGreaterThan(4)
  for (const url of pages) {
    await page.goto(url)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), url).toBeLessThanOrEqual(0)
    const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
    expect(violations.map((v) => `${url} ${v.id}: ${v.nodes.map((n) => n.target).join(' ')}`)).toEqual([])
    for (const href of await page.locator('a[href^="/"]').evaluateAll((links) => links.map((a) => (a as HTMLAnchorElement).href))) {
      expect((await request.get(href)).status(), href).toBe(200)
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/docs/command-line')
  await page.screenshot({ path: 'shots/docs.png', fullPage: true })
})

test('figures are shortened against Aegis, never in its favour', () => {
  expect(pct(99.9561)).toBe('99.9%') // found: down
  expect(pct(99.99)).toBe('99.9%') // not 100% while anything was missed
  expect(pct(100)).toBe('100%')
  expect(pct(29)).toBe('29.0%') // 0.29 × 100 is 28.999… in floating point
  expect(pct(5.678)).toBe('5.67%')
  expect(per1k(3.951)).toBe('4.0') // false alarms: up
  expect(per1k(3.9)).toBe('3.9')
  expect(per1k(311.2)).toBe('312')
  expect(fine(0.921)).toBe('0.93')
  expect(up(22.2, 0)).toBe('23')
})

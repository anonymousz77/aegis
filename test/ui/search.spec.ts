import { AxeBuilder } from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { FromView, ToView, ViewHit, ViewState } from '../../src/extension/search/protocol'
import { previewOf, queryTerms } from '../../src/core/search/preview'
import { THEMES } from './themes'

/**
 * The search view as it ships (same HTML, CSP, stylesheet and script), in the
 * browser engine VS Code uses, with a stand-in for the extension host.
 */
const ROOT = path.resolve(__dirname, '../..')
const ORIGIN = 'https://aegis.test'
const SHOTS = path.join(ROOT, '.playwright-out', 'shots')

/** The page template, read from the source so that this test never drifts from it. */
function pageHtml(): string {
  const source = fs.readFileSync(path.join(ROOT, 'src/extension/search/view.ts'), 'utf8')
  const template = /return `(<!DOCTYPE html>[\s\S]*?<\/html>)`/.exec(source)?.[1]
  if (!template) throw new Error('page template not found in view.ts')
  return template
    .replaceAll('${p.cspSource}', ORIGIN)
    .replaceAll('${p.nonce}', 'n0nce')
    .replaceAll('${p.script}', `${ORIGIN}/search.js`)
    .replaceAll('${p.style}', `${ORIGIN}/search.css`)
}

const SOURCES: Record<string, { symbol: string | null; from: number; text: string }> = {
  'src/webhooks/deliver.ts': {
    symbol: 'WebhookQueue.redeliver',
    from: 48,
    text: `async redeliver(event: WebhookEvent): Promise<void> {
  const target = await this.endpoints.find(event.endpointId)
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const response = await this.post(target, event)
    if (response.ok) return this.markDelivered(event)
    await sleep(backoff(attempt)) // 1s, 2s, 4s …
  }
  await this.deadLetters.push(event)
}`,
  },
  'services/billing/internal/payments/provider/http_retry_transport.go': {
    symbol: 'RetryTransport.RoundTrip',
    from: 112,
    text: `func (t *RetryTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	for attempt := 0; ; attempt++ {
		res, err := t.base.RoundTrip(req)
		if !shouldRetry(res, err) || attempt == t.max {
			return res, err
		}
	}
}`,
  },
  'README.md': { symbol: null, from: 31, text: 'Failed requests are retried three times with exponential backoff.\nSet `RETRY_LIMIT` to change that.' },
  'scripts/deploy.py': {
    symbol: 'wait_until_healthy',
    from: 9,
    text: `def wait_until_healthy(url: str, timeout: float = 60.0) -> None:
    """Retry the health check until it succeeds <img src=x onerror=alert(1)>."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if requests.get(url, timeout=2).ok:
            return`,
  },
}

function fixtureHits(query: string): ViewHit[] {
  return Object.entries(SOURCES).map(([file, s]) => {
    const lines = [...Array<string>(s.from - 1).fill(''), ...s.text.split('\n')]
    const p = previewOf(lines, s.from, lines.length, queryTerms(query))
    return { symbol: s.symbol, file, folder: null, startLine: s.from, endLine: lines.length, previewLine: p.startLine, preview: p.lines }
  })
}

interface Host {
  sent: () => Promise<FromView[]>
  post: (m: ToView) => Promise<void>
  problems: string[]
}

async function openView(page: Page, theme = 'dark', state: ViewState = { kind: 'ready', files: 1248, limited: false }): Promise<Host> {
  const problems: string[] = []
  page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && problems.push(m.text()))
  page.on('pageerror', (e) => problems.push(e.message))
  page.on('dialog', (d) => (problems.push(`dialog: ${d.message()}`), void d.dismiss()))
  await page.route('**/*', (route) => {
    const url = route.request().url()
    if (url === `${ORIGIN}/`) return route.fulfill({ contentType: 'text/html', body: pageHtml() })
    if (url === `${ORIGIN}/search.js`) return route.fulfill({ contentType: 'text/javascript', path: path.join(ROOT, 'out/webview/search.js') })
    if (url === `${ORIGIN}/search.css`) return route.fulfill({ contentType: 'text/css', path: path.join(ROOT, 'media/search.css') })
    problems.push(`request: ${url}`)
    return route.abort()
  })
  await page.addInitScript(
    ({ t, saved }) => {
      const w = window as unknown as Record<string, unknown>
      const sent: unknown[] = []
      w.__sent = sent
      w.acquireVsCodeApi = (): unknown => ({
        postMessage: (m: unknown) => void sent.push(m),
        getState: () => JSON.parse(sessionStorage.getItem('state') ?? saved),
        setState: (s: unknown) => sessionStorage.setItem('state', JSON.stringify(s)),
      })
      document.addEventListener('DOMContentLoaded', () => {
        for (const [k, v] of Object.entries(t.vars)) document.documentElement.style.setProperty(k, v)
        document.documentElement.style.background = t.background
        document.body.classList.add(t.className)
      })
    },
    { t: THEMES[theme], saved: 'null' }
  )
  await page.goto(`${ORIGIN}/`)
  const host: Host = {
    sent: () => page.evaluate(() => (window as unknown as { __sent: FromView[] }).__sent),
    post: (m) => page.evaluate((x) => window.postMessage(x, '*'), m),
    problems,
  }
  await expect.poll(host.sent).toContainEqual({ type: 'ready' })
  await host.post({ type: 'state', state })
  return host
}

async function ask(page: Page, host: Host, query: string, hits: ViewHit[] = fixtureHits(query)): Promise<number> {
  await page.getByRole('combobox').fill(query)
  const last = async (): Promise<FromView | undefined> => (await host.sent()).filter((m) => m.type === 'search').at(-1)
  await expect.poll(async () => ((await last()) as { query?: string } | undefined)?.query).toBe(query)
  const { id } = (await last()) as { id: number }
  await host.post({ type: 'results', id, hits })
  if (hits.length > 0) await expect(page.getByRole('option')).toHaveCount(hits.length)
  return id
}

test('finds, moves and opens with the keyboard alone', async ({ page }) => {
  await page.setViewportSize({ width: 340, height: 700 })
  const host = await openView(page)
  await host.post({ type: 'focus' })
  const input = page.getByRole('combobox')
  await expect(input).toBeFocused()
  const id = await ask(page, host, 'retry a failed request')
  const options = page.getByRole('option')
  await expect(page.getByRole('status')).toHaveText('4 results')
  await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowUp')
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect(input).toHaveAttribute('aria-activedescendant', 'hit-1')
  await page.keyboard.press('Enter')
  await page.keyboard.press('PageDown')
  await page.keyboard.press('Control+Enter')
  await options.nth(0).click()
  await expect(input).toBeFocused()
  expect((await host.sent()).filter((m) => m.type === 'open')).toEqual([
    { type: 'open', id, index: 1, beside: false, keepFocus: false },
    { type: 'open', id, index: 3, beside: true, keepFocus: false },
    { type: 'open', id, index: 0, beside: false, keepFocus: true },
  ])
  await page.keyboard.press('Escape')
  await expect(input).toHaveValue('')
  await expect(options).toHaveCount(0)
  await expect(page.getByRole('status')).toHaveText('1,248 files indexed')
  expect(host.problems).toEqual([])
})

test('shows file content as text, never as markup', async ({ page }) => {
  const host = await openView(page)
  await ask(page, host, 'retry the health check')
  await expect(page.getByText('<img src=x onerror=alert(1)>')).toBeVisible()
  expect(await page.locator('img').count()).toBe(0)
  expect(host.problems).toEqual([])
})

test('ignores answers to older questions', async ({ page }) => {
  const host = await openView(page)
  const id = await ask(page, host, 'retry')
  await page.getByRole('combobox').fill('retry request')
  await expect.poll(async () => (await host.sent()).filter((m) => m.type === 'search').length).toBe(2)
  await host.post({ type: 'results', id, hits: [] })
  await expect(page.getByRole('option')).toHaveCount(4)
  await page.getByRole('combobox').fill('')
  await expect(page.getByRole('option')).toHaveCount(0)
  await host.post({ type: 'results', id: id + 1, hits: fixtureHits('retry') })
  await expect(page.getByRole('option')).toHaveCount(0)
})

test('every state says what is going on and what to do', async ({ page }) => {
  const host = await openView(page, 'dark', { kind: 'noFolder' })
  const actions = async (): Promise<unknown[]> => (await host.sent()).filter((m) => m.type === 'action')
  const states: [ViewState, string, string | null, string | null][] = [
    [{ kind: 'noFolder' }, 'Open a folder to search it', 'Open Folder', 'openFolder'],
    [{ kind: 'disabled' }, 'Search is turned off', 'Turn On Search', 'enable'],
    [{ kind: 'untrusted' }, 'Trust this folder to search it', 'Manage Trust', 'trust'],
    [{ kind: 'setup', megabytes: '23', host: 'huggingface.co', damaged: false }, 'Search needs a one-time download', 'Download Model', 'download'],
    [{ kind: 'setup', megabytes: '23', host: 'huggingface.co', damaged: false }, 'Search needs a one-time download', 'Install from Folder', 'installFromFolder'],
    [{ kind: 'setup', megabytes: '23', host: 'huggingface.co', damaged: true }, 'The search model is damaged', 'Download Again', 'download'],
    [{ kind: 'failed', reason: 'the embedding workers stopped: out of memory' }, 'Search stopped working', 'Try Again', 'retry'],
    [{ kind: 'indexing', done: 340, total: 1248 }, 'Describe the code you are looking for', 'Stop', 'cancel'],
  ]
  for (const [state, heading, label, action] of states) {
    await host.post({ type: 'state', state })
    await expect(page.getByRole('heading')).toHaveText(heading)
    await page.getByRole('button', { name: label as string }).click()
    expect((await actions()).at(-1)).toEqual({ type: 'action', action })
  }
  await expect(page.getByRole('status')).toContainText('Indexing 340 of 1,248 files')
  await ask(page, host, 'something that is not there', [])
  await expect(page.getByRole('heading')).toHaveText('No matching code')
  // When indexing ends, the question on screen is asked again by itself.
  await host.post({ type: 'state', state: { kind: 'ready', files: 1248, limited: true } })
  await expect.poll(async () => (await host.sent()).filter((m) => m.type === 'search').length).toBe(2)
  await expect(page.getByText('aegis.search.maxChunks')).toBeVisible()
  expect(host.problems).toEqual([])
})

test('examples fill the field and search', async ({ page }) => {
  const host = await openView(page)
  await page.getByRole('button', { name: 'read settings from a file' }).click()
  await expect(page.getByRole('combobox')).toHaveValue('read settings from a file')
  await expect.poll(async () => (await host.sent()).some((m) => m.type === 'search')).toBe(true)
})

/** WCAG contrast of every visible text run against the colour behind it. */
async function lowContrast(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const rgba = (c: string): number[] => {
      const n = (c.match(/[\d.]+/g) ?? []).map(Number)
      return [n[0], n[1], n[2], n[3] ?? 1]
    }
    const over = (top: number[], under: number[]): number[] => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1)
    const light = (c: number[]): number => {
      const [r, g, b] = c.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const bad: string[] = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const e = n.parentElement as HTMLElement
      if (!n.textContent?.trim() || e.closest('script,[hidden]')) continue
      const chain: number[][] = []
      for (let p: HTMLElement | null = e; p; p = p.parentElement) chain.unshift(rgba(getComputedStyle(p).backgroundColor))
      const back = chain.reduce((under, top) => over(top, under), [0, 0, 0, 1])
      const [a, b] = [light(over(rgba(getComputedStyle(e).color), back)), light(back)]
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
      if (ratio < 4.5) bad.push(`${ratio.toFixed(2)} ${e.className || e.tagName}: ${n.textContent.trim().slice(0, 40)}`)
    }
    return bad
  })
}

/** Roles, names, target sizes and the rest of WCAG 2.2 AA that a program can check. */
async function violations(page: Page): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`)
}

for (const theme of Object.keys(THEMES)) {
  for (const width of [260, 420, 900]) {
    test(`${theme} theme at ${width} px: readable, nothing cut off or overlapping`, async ({ page }) => {
      await page.setViewportSize({ width, height: 640 })
      const host = await openView(page, theme)
      await page.screenshot({ path: path.join(SHOTS, `${theme}-${width}-start.png`) })
      expect(await lowContrast(page)).toEqual([])
      expect(await violations(page)).toEqual([])
      await host.post({ type: 'focus' })
      await ask(page, host, 'retry a failed request')
      await page.getByRole('option').nth(1).hover()
      await page.screenshot({ path: path.join(SHOTS, `${theme}-${width}-results.png`) })
      expect(await lowContrast(page)).toEqual([])
      expect(await violations(page)).toEqual([])
      await expect(page.getByRole('option').first()).toHaveAccessibleName('WebhookQueue.redeliver 48–56 deliver.ts src/webhooks')
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
      await host.post({ type: 'state', state: { kind: 'setup', megabytes: '23', host: 'huggingface.co', damaged: false } })
      await expect(page.getByRole('button', { name: 'Download Model' })).toBeVisible()
      await page.screenshot({ path: path.join(SHOTS, `${theme}-${width}-setup.png`) })
      expect(await lowContrast(page)).toEqual([])
      expect(await violations(page)).toEqual([])
      expect(host.problems).toEqual([])
    })
  }
}

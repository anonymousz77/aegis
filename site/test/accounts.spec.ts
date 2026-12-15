import fs from 'node:fs'
import path from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import example from '../src/data/example-history.json' with { type: 'json' }

const SERVICE = 'https://thosjvgytuityrwmsyrw.supabase.co'
/** The picture of the deck that can be seen, where the deck is shown in pictures. */
const shown = (page: Page) => page.locator('#deck3d .shot:visible')
const SESSION_KEY = 'sb-thosjvgytuityrwmsyrw-auth-token'
const ACCOUNT_PAGES = ['/signin', '/signup', '/forgot', '/reset', '/dashboard', '/account']
const user = {
  id: '11111111-1111-4111-8111-111111111111',
  aud: 'authenticated',
  role: 'authenticated',
  email: 'sam@example.com',
  created_at: '2026-12-01T10:00:00Z',
  app_metadata: {},
  user_metadata: { display_name: 'Sam' },
}
const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url')
const session = {
  access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: user.id, role: 'authenticated', exp: 4102444800 })}.x`,
  token_type: 'bearer',
  expires_in: 3600,
  expires_at: 4102444800,
  refresh_token: 'r',
  user,
}

interface Service {
  sent: Array<{ method: string; url: string; body: unknown }>
}

/** The account service, played by the test: nothing leaves the machine. */
async function service(page: Page, { signedIn = true, reports = example.reports as object[], theme = 'auto' } = {}): Promise<Service> {
  const record: Service = { sent: [] }
  if (signedIn) await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [SESSION_KEY, JSON.stringify(session)])
  await page.route(`${SERVICE}/**`, async (route) => {
    const req = route.request()
    const url = req.url()
    const body = req.postData() ? JSON.parse(req.postData()!) : null
    record.sent.push({ method: req.method(), url, body })
    if (url.includes('/auth/v1/user')) return route.fulfill({ json: user })
    if (url.includes('/auth/v1/logout')) return route.fulfill({ status: 204 })
    if (url.includes('/rest/v1/rpc/delete_my_account')) return route.fulfill({ status: 204 })
    if (url.includes('/rest/v1/profiles')) {
      if (req.method() === 'GET') return route.fulfill({ json: [{ id: user.id, display_name: 'Sam', theme }] })
      // An upsert asked to return the row it wrote.
      if (req.method() === 'POST') return route.fulfill({ status: 201, json: [{ id: user.id }] })
      return route.fulfill({ status: 204 })
    }
    if (url.includes('/rest/v1/reports')) {
      if (req.method() === 'HEAD') return route.fulfill({ status: 200, headers: { 'content-range': `0-0/${reports.length}` } })
      if (req.method() === 'GET') return route.fulfill({ json: reports })
      if (req.method() === 'POST') return route.fulfill({ status: 201, json: { id: 'fresh', created_at: '2026-12-15T12:00:00Z', ...body } })
      return route.fulfill({ status: 204 })
    }
    return route.fulfill({ status: 404, json: { message: 'not mocked' } })
  })
  return record
}

async function accessible(page: Page, where: string): Promise<void> {
  // Contrast is measured on the settled page, not halfway through the cards being dealt.
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished)))
  const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
  const culprits = over > 0 ? await page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5).slice(-4).map((e) => `${e.tagName.toLowerCase()}.${e.className}`).join(', ')) : ''
  expect(over, `${where} overflows: ${culprits}`).toBeLessThanOrEqual(0)
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
  expect(violations.map((v) => `${where} ${v.id}: ${v.nodes.map((n) => n.target).join(' ')}`)).toEqual([])
}

for (const [width, theme] of [[320, 'light'], [375, 'light'], [1440, 'light'], [375, 'dark'], [1440, 'dark']] as const) {
  test(`new pages at ${width} px, ${theme}: no overflow, no accessibility violation, no error`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.addInitScript((t) => localStorage.setItem('aegis-theme', t), theme)
    const errors: string[] = []
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
    page.on('pageerror', (e) => errors.push(e.message))
    for (const path of ['/results', '/changelog', '/signin', '/signup', '/forgot', '/reset']) {
      await service(page, { signedIn: false })
      await page.goto(path)
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      await accessible(page, `${path} ${width} ${theme}`)
    }
    // Signed in, the colours follow the profile: here it holds the same choice.
    await service(page, { theme })
    for (const path of ['/dashboard', '/account']) {
      await page.goto(path)
      await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('', { timeout: 10_000 })
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      await page.waitForTimeout(700) // the cards are dealt
      await accessible(page, `${path} ${width} ${theme}`)
      await page.screenshot({ path: `shots/${path.slice(1)}-${width}-${theme}.png`, fullPage: true })
    }
    expect(errors).toEqual([])
  })
}

test('only the account pages may connect, and only to the account service', async ({ request }) => {
  const policy = async (path: string) => (await request.get(path)).headers()['content-security-policy'] ?? ''
  for (const path of ['/', '/results', '/changelog', '/docs/install', '/accounts', '/signin.html']) {
    expect(await policy(path), path).toContain("connect-src 'none'")
  }
  for (const path of ACCOUNT_PAGES) {
    const p = await policy(path)
    expect(p, path).toContain(`connect-src ${SERVICE};`)
    expect(p, path).not.toContain('unsafe')
    expect(p, path).toContain("form-action 'none'")
  }
})

test('account pages stay out of search engines and the site map', async ({ page, request }) => {
  const map = await (await request.get('/sitemap-0.xml')).text()
  for (const path of ACCOUNT_PAGES) {
    expect(map).not.toContain(`${path}<`)
    await service(page, { signedIn: false })
    await page.goto(path)
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex')
  }
  expect(map).toContain('/results<')
})

test.describe('colours', () => {
  test.use({ timezoneId: 'UTC' })

  test('auto follows the clock: light by day, dark at night', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-12-15T10:00:00Z'))
    await page.goto('/results')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await expect(page.locator('html')).toHaveAttribute('data-theme-choice', 'auto')
    await page.clock.setFixedTime(new Date('2026-12-15T22:30:00Z'))
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  })

  test('a choice is kept across pages and reloads', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-12-15T10:00:00Z'))
    await page.goto('/')
    await page.locator('.theme label', { hasText: 'Dark' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await page.goto('/changelog')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(page.locator('.theme input[value="dark"]')).toBeChecked()
    await page.locator('.theme label', { hasText: 'Auto' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  })
})

test('the deck stands in three dimensions, drawn off the main thread, and the flat cards remain for screen readers', async ({ page }) => {
  const workers: string[] = []
  page.on('worker', (w) => workers.push(w.url()))
  await page.goto('/')
  await expect(page.locator('#deck3d canvas.drawn')).toBeVisible({ timeout: 20_000 })
  expect(workers.some((u) => /deck-worker/.test(u))).toBe(true)
  // Out of view, still read out: one pixel, clipped, and every card is in the accessibility tree.
  const flat = page.locator('.hero > .needle')
  expect(await flat.evaluate((e) => [e.getBoundingClientRect().width, getComputedStyle(e).clipPath])).toEqual([1, 'inset(50%)'])
  await expect(page.getByRole('list', { name: /strings of an example file/ }).getByRole('listitem')).toHaveCount(await flat.locator(':scope > li').count())
  await page.getByRole('button', { name: /Sorted/ }).click()
  await expect(page.getByRole('button', { name: /Sorted/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('#deck3d .say')).not.toBeEmpty()
})

for (const [when, body] of [
  ['before it started', "self.onmessage = () => setTimeout(() => postMessage({ type: 'fail' }), 300)"],
  ['after it started', "self.onmessage = (e) => { if (e.data.type === 'init') { postMessage({ type: 'ready' }); setTimeout(() => postMessage({ type: 'fail' }), 400) } }"],
]) {
  test(`a deck that fails ${when} gives way to pictures in the same room, and is not tried again`, async ({ page }) => {
    // A worker that fails, as one does where WebGL is refused or the graphics card resets.
    let tries = 0
    await page.route('**/deck-worker*', (route) => {
      tries += 1
      return route.fulfill({ contentType: 'text/javascript', body })
    })
    await page.addInitScript(() => {
      ;(window as unknown as { shift: number }).shift = 0
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as Array<{ value: number; hadRecentInput: boolean }>) if (!e.hadRecentInput) (window as unknown as { shift: number }).shift += e.value
      }).observe({ type: 'layout-shift', buffered: true })
    })
    await page.goto('/')
    await expect(page.locator('html')).toHaveClass(/\bdeck-still\b/, { timeout: 10_000 })
    await expect(page.locator('#deck3d canvas')).toHaveCount(0)
    await expect(shown(page)).toHaveAttribute('src', /still-\d-(light|dark)\.webp/)
    await page.getByRole('button', { name: /Offline/ }).click()
    await expect(shown(page)).toHaveAttribute('src', /still-3-/)
    await expect(page.locator('#deck3d .say')).toContainText('All of it happens on your machine')
    expect(await page.evaluate(() => (window as unknown as { shift: number }).shift)).toBeLessThan(0.01)
    // The next visit goes straight to the pictures.
    await page.reload()
    await expect(page.locator('html')).toHaveClass(/\bdeck-still\b/)
    await page.waitForTimeout(500)
    expect(tries).toBe(1)
  })
}

test('the pictures do not extend the week after which the deck is tried again', async ({ page }) => {
  const sixDaysAgo = String(Date.now() - 6 * 864e5)
  await page.goto('/')
  await page.evaluate((when) => localStorage.setItem('aegis-deck-still', when), sixDaysAgo)
  await page.reload()
  await expect(page.locator('html')).toHaveClass(/\bdeck-still\b/)
  await expect(shown(page)).toHaveAttribute('src', /still-/)
  expect(await page.evaluate(() => localStorage.getItem('aegis-deck-still'))).toBe(sixDaysAgo)
  // Past the week the deck is drawn again.
  await page.evaluate(() => localStorage.setItem('aegis-deck-still', String(Date.now() - 8 * 864e5)))
  await page.reload()
  await expect(page.locator('html')).not.toHaveClass(/\bdeck-still\b/)
})

test('pictures of the deck still change with the colour mode once the demo has sealed the page', async ({ page }) => {
  await page.route('**/deck-worker*', (route) => route.fulfill({ contentType: 'text/javascript', body: "self.onmessage = () => postMessage({ type: 'fail' })" }))
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  await page.locator('.theme label', { hasText: 'Light' }).click()
  await expect(page.locator('html')).toHaveClass(/\bdeck-still\b/)
  await page.getByRole('button', { name: 'Sort the strings' }).click()
  await expect(page.getByRole('status')).toContainText('like a key', { timeout: 45_000 })
  const refused: string[] = []
  page.on('console', (m) => m.type() === 'error' && refused.push(m.text()))
  await page.locator('.theme label', { hasText: 'Dark' }).click()
  await expect(shown(page)).toHaveAttribute('src', /still-\d-dark\.webp/)
  await expect.poll(() => shown(page).evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
  expect(refused.filter((t) => /deck\/still/.test(t))).toEqual([])
})

test('a step picked while the deck is being set up is kept, in words at once and in the drawing once ready', async ({ page }) => {
  // A worker that takes its time, and reports each step it is told to draw.
  await page.route('**/deck-worker*', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: "const seen = new BroadcastChannel('deck-test'); self.onmessage = (e) => { if (e.data.type === 'init') setTimeout(() => postMessage({ type: 'ready' }), 2500); if (e.data.type === 'step') seen.postMessage(e.data.step) }",
    }),
  )
  await page.goto('/')
  await page.evaluate(() => {
    const w = window as unknown as { drawn: number[] }
    w.drawn = []
    new BroadcastChannel('deck-test').onmessage = (e) => w.drawn.push(e.data)
  })
  await page.getByRole('button', { name: /Offline/ }).click()
  await expect(page.getByRole('button', { name: /Offline/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('#deck3d .say')).toContainText('All of it happens on your machine')
  await expect(page.locator('#deck3d canvas.drawn')).toHaveCount(1, { timeout: 10_000 })
  await expect.poll(() => page.evaluate(() => (window as unknown as { drawn: number[] }).drawn)).toEqual([3])
  // The opening sort does not take the step back.
  await page.waitForTimeout(4500)
  expect(await page.evaluate(() => (window as unknown as { drawn: number[] }).drawn)).toEqual([3])
  await expect(page.getByRole('button', { name: /Offline/ })).toHaveAttribute('aria-pressed', 'true')
})

test('the database keeps every row to its owner', () => {
  const dir = path.join(import.meta.dirname, '../supabase/migrations')
  const sql = fs.readdirSync(dir).sort().map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n')
  const tables = [...sql.matchAll(/create table (public\.\w+)/g)].map((m) => m[1])
  expect(tables).toEqual(['public.profiles', 'public.reports'])
  for (const table of tables) expect(sql).toContain(`alter table ${table} enable row level security;`)
  const policies = [...sql.matchAll(/create policy "[^"]+" on (public\.\w+) for (\w+) to (\w+) (.*);/g)]
  expect(policies.length).toBeGreaterThanOrEqual(7)
  for (const [line, , action, role, rest] of policies) {
    expect(role, line).toBe('authenticated')
    expect(rest, line).toMatch(/\(select auth\.uid\(\)\) = (id|user_id)/)
    if (action === 'update') expect(rest, line).toMatch(/using .* with check /)
  }
  expect(sql).toContain('revoke all on public.profiles, public.reports from anon;')
  // The one privileged function sits outside the exposed schema and acts only on the caller.
  expect([...sql.matchAll(/function (\S+)\(\)[^;]*?security definer/g)].map((m) => m[1])).toEqual(['private.delete_user'])
})

test('without a way to draw, the deck steps aside and the flat cards show', async ({ page }) => {
  await page.addInitScript(() => {
    delete (HTMLCanvasElement.prototype as Partial<HTMLCanvasElement>).transferControlToOffscreen
  })
  await page.goto('/')
  await expect(page.locator('html')).not.toHaveClass(/\bgl\b/)
  await expect(page.locator('#deck3d')).toBeHidden()
  await expect(page.locator('.hero > .needle')).toBeVisible()
})

test('someone not signed in is sent to sign in, and back afterwards', async ({ page }) => {
  await service(page, { signedIn: false })
  await page.goto('/dashboard')
  await expect(page).toHaveURL(/\/signin\?next=%2Fdashboard$/)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in')
})

test('the dashboard greets by name and shows every report', async ({ page }) => {
  await service(page)
  await page.goto('/dashboard')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^Good (night|morning|afternoon|evening), Sam$/)
  await expect(page.locator('#plot .col')).toHaveCount(example.reports.length)
  await expect(page.locator('#rows tr')).toHaveCount(example.reports.length)
  await expect(page.locator('.mast [data-account]')).toHaveText('Sam’s dashboard')
  await page.locator('#plot').focus()
  await expect(page.locator('#tip')).toBeVisible()
  await page.keyboard.press('Home')
  await expect(page.locator('#tip')).toContainText('16')
})

test('a report is read in the browser, and only its counts are sent', async ({ page }) => {
  const record = await service(page, { reports: [] })
  await page.goto('/dashboard')
  await expect(page.locator('#first')).toBeVisible()
  const secret = ['AKIA', 'Q3EXAMPLE', '7ZX2PL9'].join('')
  const report = {
    tool: { name: 'aegis', version: '1.0.3' },
    stats: { files: 42, durationMs: 812, stage2: 'native', suppressed: {}, coverage: {}, limits: {}, findings: 2 },
    findings: [
      { ruleId: 'aws-access-token', vendor: 'AWS Access Key ID', severity: 'high', source: 'rule', file: 'src/private/keys.ts', line: 3, column: 9, maskedPreview: `${secret.slice(0, 4)}…` },
      { ruleId: null, vendor: 'Credential of an unknown vendor', severity: 'medium', source: 'model', file: 'config/secret-place.env', line: 1, column: 1, maskedPreview: '••••' },
    ],
  }
  await page.locator('#file').setInputFiles({ name: 'aegis-report.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(report)) })
  await expect(page.locator('#counts')).toContainText('2findings')
  await page.getByLabel('Project', { exact: true }).fill('payments-api')
  await page.getByRole('button', { name: 'Save the counts' }).click()
  await expect(page.locator('#add-status')).toContainText('Saved to payments-api')
  await expect(page.locator('#plot .col')).toHaveCount(1)

  const post = record.sent.find((r) => r.method === 'POST')
  expect(post?.url).toContain('/rest/v1/reports')
  const sent = JSON.stringify(post?.body)
  for (const leak of ['src/private', 'keys.ts', 'secret-place', secret.slice(0, 4), 'maskedPreview', 'aws-access-token']) expect(sent).not.toContain(leak)
  expect(Object.keys(post?.body as object).sort()).toEqual(
    ['by_severity', 'by_source', 'by_vendor', 'commits', 'created_at', 'duration_ms', 'files', 'findings', 'label', 'stage2', 'tool_version'].sort(),
  )
  expect(post?.body).toMatchObject({ label: 'payments-api', files: 42, findings: 2, by_severity: { high: 1, medium: 1, low: 0 }, by_source: { rule: 1, model: 1, entropy: 0 } })
})

test('a file that is no Aegis report is refused with a way out', async ({ page }) => {
  const record = await service(page, { reports: [] })
  await page.goto('/dashboard')
  await page.locator('#file').setInputFiles({ name: 'other.json', mimeType: 'application/json', buffer: Buffer.from('{"tool":{"name":"gitleaks"}}') })
  await expect(page.locator('#add-status')).toHaveText(/not an Aegis report.*aegis scan \. --format json/)
  await page.locator('#file').setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{"tool":') })
  await expect(page.locator('#add-status')).toContainText('not JSON')
  expect(record.sent.filter((r) => r.method === 'POST')).toEqual([])
})

test('a report saved by a shell in UTF-16 is read all the same', async ({ page }) => {
  await service(page, { reports: [] })
  await page.goto('/dashboard')
  // What `>` writes in Windows PowerShell 5.1: UTF-16 little-endian behind a byte-order mark.
  const report = { tool: { name: 'aegis', version: '1.0.3' }, stats: { files: 3 }, findings: [] }
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(JSON.stringify(report), 'utf16le')])
  await page.locator('#file').setInputFiles({ name: 'aegis-report.json', mimeType: 'application/json', buffer: utf16 })
  await expect(page.locator('#add-status')).not.toContainText('not JSON')
  await expect(page.locator('#counts')).toContainText('0findings')
})

test('a colour chosen on a page that may not connect reaches the account on the next account page', async ({ page }) => {
  const record = await service(page, { theme: 'auto' })
  await page.goto('/results')
  await page.locator('.theme label').filter({ hasText: 'Dark' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.goto('/dashboard')
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('', { timeout: 10_000 })
  await expect.poll(() => record.sent.find((r) => r.method === 'POST' && r.url.includes('/rest/v1/profiles'))?.body).toMatchObject({ id: user.id, theme: 'dark' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  expect(await page.evaluate(() => localStorage.getItem('aegis-theme-unsaved'))).toBeNull()
})

test('the colour switch works where the browser keeps no storage', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new DOMException('Storage is blocked', 'SecurityError')
      },
    })
  })
  await page.goto('/results')
  await page.locator('.theme label').filter({ hasText: 'Dark' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(page.getByRole('radio', { name: 'Dark' })).toBeChecked()
  expect(errors).toEqual([])
})

test('a reset link opened in another browser says so, instead of calling itself expired', async ({ page }) => {
  await service(page, { signedIn: false })
  await page.goto('/reset?code=made-up-code')
  await expect(page.locator('.waiting')).toContainText('works only in the browser where you asked for it')
  await expect(page.locator('#form')).toBeHidden()
})

test('the example fills an empty dashboard and is never saved', async ({ page }) => {
  const record = await service(page, { reports: [] })
  await page.goto('/dashboard')
  await page.getByRole('button', { name: 'Show an example' }).click()
  await expect(page.locator('#example-note')).toBeVisible()
  await expect(page.locator('#plot .col')).toHaveCount(example.reports.length)
  await expect(page.locator('#rows button')).toHaveCount(0)
  await page.getByRole('button', { name: 'Hide the example' }).click()
  await expect(page.locator('#history')).toBeHidden()
  expect(record.sent.filter((r) => r.method !== 'GET' && r.method !== 'HEAD')).toEqual([])
})

test('a report is deleted only after a second yes', async ({ page }) => {
  const record = await service(page)
  await page.goto('/dashboard')
  await page.locator('#rows tr').first().getByRole('button', { name: /^Delete the report/ }).click()
  await page.getByRole('button', { name: 'Keep' }).click()
  expect(record.sent.filter((r) => r.method === 'DELETE')).toEqual([])
  await page.locator('#rows tr').first().getByRole('button', { name: /^Delete the report/ }).click()
  await page.getByRole('button', { name: 'Yes, delete' }).click()
  await expect(page.locator('#rows tr')).toHaveCount(example.reports.length - 1)
  expect(record.sent.filter((r) => r.method === 'DELETE')).toHaveLength(1)
})

test('an account is deleted after a second yes, and the browser forgets it', async ({ page }) => {
  const record = await service(page)
  await page.goto('/account')
  await expect(page.locator('#email')).toHaveText(user.email)
  await page.getByRole('button', { name: 'Delete my account' }).click()
  await page.getByRole('button', { name: 'Yes, delete my account' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your account is deleted')
  expect(record.sent.some((r) => r.method === 'POST' && r.url.endsWith('/rest/v1/rpc/delete_my_account'))).toBe(true)
  expect(await page.evaluate((key) => localStorage.getItem(key), SESSION_KEY)).toBeNull()
  await expect(page.locator('.mast [data-account]')).toHaveText('Sign in')
})

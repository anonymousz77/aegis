import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildBaseline, parseBaseline, serializeBaseline } from '../../src/core/baseline'
import { SuppressionStore } from '../../src/extension/suppressions'

const PAT = ['ghp', '_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5'].join('')

let root: string
let file: string
let text: string
let finding: { ruleId: string | null; startOffset: number; endOffset: number }

beforeEach(() => {
  fs.mkdirSync(path.join(process.cwd(), '.vitest-tmp'), { recursive: true })
  root = fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'supp-'))
  file = path.join(root, 'src', 'app.ts')
  fs.mkdirSync(path.dirname(file))
  text = `const a = 1\nconst token = "${PAT}"\n`
  fs.writeFileSync(file, text)
  const start = text.indexOf(PAT)
  finding = { ruleId: 'github-pat', startOffset: start, endOffset: start + PAT.length }
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

const store = (warn = vi.fn()): SuppressionStore => new SuppressionStore((p) => (p.startsWith(root) ? root : undefined), warn)

describe('SuppressionStore', () => {
  it('suppresses nothing without markers or files', () => {
    expect(store().isSuppressed(file, text, finding)).toBe(false)
  })

  it('honours inline allow markers', () => {
    const marked = text.replace('const token', '// aegis-allow-next-line\nconst token')
    const start = marked.indexOf(PAT)
    expect(store().isSuppressed(file, marked, { ...finding, startOffset: start, endOffset: start + PAT.length })).toBe(true)
  })

  it('suppresses a finding recorded in the workspace baseline and notices later edits to the file', () => {
    const s = store()
    expect(s.isSuppressed(file, text, finding)).toBe(false)
    const b = buildBaseline([{ ruleId: 'github-pat', secret: PAT, file: 'src/app.ts', line: 2 }])
    fs.writeFileSync(path.join(root, '.aegis-baseline.json'), serializeBaseline(b))
    // Different mtime resolution on some file systems: force a visible change.
    const later = new Date(Date.now() + 5000)
    fs.utimesSync(path.join(root, '.aegis-baseline.json'), later, later)
    expect(s.isSuppressed(file, text, finding)).toBe(true)
  })

  it('ignores an invalid baseline with one warning', () => {
    fs.writeFileSync(path.join(root, '.aegis-baseline.json'), '{"version": 1, "evil": "x"}')
    const warn = vi.fn()
    const s = store(warn)
    expect(s.isSuppressed(file, text, finding)).toBe(false)
    expect(s.isSuppressed(file, text, finding)).toBe(false)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0][0]).toMatch(/\.aegis-baseline\.json/)
  })

  it('never puts file-controlled text in the user-facing warning (notifications render links)', () => {
    fs.writeFileSync(path.join(root, '.aegis-baseline.json'), '{"version": 1, "[Fix](command:evil.run)": "x"}')
    const warn = vi.fn()
    store(warn).isSuppressed(file, text, finding)
    const [message, detail] = warn.mock.calls[0]
    expect(message).not.toContain('command:evil')
    expect(detail).toContain('command:evil') // kept for the log only
  })

  it('adds findings to the baseline, creating it with a fresh salt, without storing the secret', async () => {
    const s = store()
    await s.addToBaseline(file, text, finding)
    const raw = fs.readFileSync(path.join(root, '.aegis-baseline.json'), 'utf8')
    expect(raw).not.toContain(PAT)
    const b = parseBaseline(JSON.parse(raw))
    expect(b.findings).toEqual([expect.objectContaining({ ruleId: 'github-pat', file: 'src/app.ts', line: 2 })])
    expect(s.isSuppressed(file, text, finding)).toBe(true)
  })

  it('never flags the valid baseline file itself', async () => {
    const s = store()
    await s.addToBaseline(file, text, finding)
    const own = path.join(root, '.aegis-baseline.json')
    const raw = fs.readFileSync(own, 'utf8')
    const salt = /"salt": "([0-9a-f]+)"/.exec(raw)![1]
    const at = raw.indexOf(salt)
    expect(s.isSuppressed(own, raw, { ruleId: null, startOffset: at, endOffset: at + 64 })).toBe(true)
  })

  it('adds values to the allowlist in .aegis/allowlist.json', async () => {
    const s = store()
    await s.addToAllowlist(file, text, finding)
    expect(fs.existsSync(path.join(root, '.aegis', 'allowlist.json'))).toBe(true)
    expect(s.isSuppressed(file, text, finding)).toBe(true)
  })

  it('refuses to add for files outside every workspace folder', async () => {
    const outside = new SuppressionStore(() => undefined, vi.fn())
    await expect(outside.addToBaseline(file, text, finding)).rejects.toThrow(/workspace folder/)
  })
})

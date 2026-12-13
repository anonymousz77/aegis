import { describe, expect, it } from 'vitest'
import { globMatcher } from '../../../src/core/search/glob'
import { previewOf, queryTerms } from '../../../src/core/search/preview'
import { blankSecrets } from '../../../src/core/search/redact'
import { FAKE_GITHUB_PAT } from '../../helpers/fakeSecrets'

describe('globMatcher', () => {
  it.each([
    ['**/node_modules', 'a/node_modules/x.js', true],
    ['**/node_modules', 'node_modules/x.js', true],
    ['**/node_modules', 'my_node_modules.ts', false],
    ['dist/**', 'dist/a/b.js', true],
    ['dist/**', 'src/dist.ts', false],
    ['dist/**', 'dist', false],
    ['**/*.{test,spec}.ts', 'src/a.spec.ts', true],
    ['**/*.{test,spec}.ts', 'src/a.ts', false],
    ['src/?.ts', 'src/a.ts', true],
    ['src/?.ts', 'src/ab.ts', false],
    ['docs', 'docs/guide.md', true],
    ['docs/', 'docs/guide.md', true],
    ['/docs', 'docs/guide.md', true],
    ['a+b(1).ts', 'a+b(1).ts', true],
    ['src/**/gen/*.ts', 'src/gen/a.ts', true],
    ['src/**/gen/*.ts', 'src/x/y/gen/a.ts', true],
    ['src/**/gen/*.ts', 'src/x/gene/a.ts', false],
    ['*.log', 'deep/app.log', false],
    ['{a,b/{c,d}}/x', 'b/d/x/y', true],
  ])('%s on %s', (glob, file, expected) => {
    expect(globMatcher(glob)(file)).toBe(expected)
  })

  it('stays fast on patterns written to be slow', () => {
    const file = `${'a/'.repeat(60)}${'a'.repeat(120)}`
    const started = performance.now()
    expect(globMatcher('**/a/'.repeat(30) + '*a'.repeat(30) + 'b')(file)).toBe(false)
    expect(globMatcher('{a,b}'.repeat(40))(file)).toBe(false)
    expect(performance.now() - started).toBeLessThan(200)
  })
})

describe('blankSecrets', () => {
  it('removes credentials, keeps line numbers and everything else', () => {
    const text = `const url = "x"\r\nconst token = "${FAKE_GITHUB_PAT}"\nexport const retries = 3\n`
    const out = blankSecrets(text, 'src/a.ts')
    expect(out).toHaveLength(text.length)
    expect(out).not.toContain(FAKE_GITHUB_PAT.slice(4, 14))
    expect(out.split('\n')).toHaveLength(text.split('\n').length)
    expect(out).toContain('const token = "')
    expect(out).toContain('export const retries = 3')
  })

  it('keeps the line breaks inside a private key', () => {
    const body = Array.from({ length: 12 }, (_, i) => `${i}`.padEnd(64, 'QmFzZTY0')).join('\n')
    const text = `a\n-----BEGIN RSA ${'PRIVATE'} KEY-----\n${body}\n-----END RSA ${'PRIVATE'} KEY-----\nb\n`
    const out = blankSecrets(text, 'k.txt')
    expect(out.split('\n')).toHaveLength(text.split('\n').length)
    expect(out.startsWith('a\n')).toBe(true)
    expect(out.trimEnd().endsWith('b')).toBe(true)
  })
})

describe('previewOf', () => {
  const source = [
    'export async function redeliver(event: Event) {',
    '  const id = event.id',
    '  audit(id)',
    '  log(id)',
    '  prepare(id)',
    '  validate(id)',
    '\tfor (let attempt = 0; attempt < MAX_RETRIES; attempt++) {',
    '    if (await postWebhook(event)) return',
    '    await sleep(backoff(attempt))',
    '  }',
    '}',
  ]

  it('shows the lines that answer the query and marks the matching words', () => {
    const p = previewOf(source, 1, 11, queryTerms('retry webhook attempts with backoff'))
    expect(p.startLine).toBe(7)
    expect(p.lines).toHaveLength(5)
    const marked = p.lines.flatMap((l) => l.marks.map(([s, e]) => l.text.slice(s, e)))
    expect(marked).toEqual(expect.arrayContaining(['attempt', 'Webhook', 'backoff']))
    expect(p.lines.every((l) => !l.text.includes('\t'))).toBe(true)
  })

  it('starts at the top when no word matches, without common indentation or trailing blanks', () => {
    const p = previewOf(['', '    first()', '      second()', '', ''], 2, 5, queryTerms('unrelated question'))
    expect(p).toEqual({ startLine: 2, lines: [{ text: 'first()', marks: [] }, { text: '  second()', marks: [] }] })
  })

  it('marks words at their start only', () => {
    const p = previewOf(['const budget = getWidth(id)'], 1, 1, queryTerms('get id'))
    expect(p.lines[0].marks.map(([s, e]) => p.lines[0].text.slice(s, e))).toEqual(['get', 'id'])
    expect(p.lines[0].marks[0][0]).toBe(15)
  })

  it('cuts very long lines and survives a file that became shorter', () => {
    expect(previewOf(['x'.repeat(5000)], 1, 1, []).lines[0].text.length).toBeLessThanOrEqual(200)
    expect(previewOf(['only'], 5, 9, [])).toEqual({ startLine: 5, lines: [] })
  })
})

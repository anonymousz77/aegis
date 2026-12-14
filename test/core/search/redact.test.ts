import { describe, expect, it } from 'vitest'
import { blankSecrets } from '../../../src/core/search/redact'

const PASSWORD = ['Maple', '42', 'river'].join('')

describe('what enters the search index', () => {
  it.each([`DB_PASSWORD = "${PASSWORD}"`, `db_password: ${PASSWORD}`, `<password>${PASSWORD}</password>`, `postgres://app:${PASSWORD}@db/app`])(
    'is free of a short password in %s',
    (text) => {
      const out = blankSecrets(`a\n${text}\nb`, 'app.txt')
      expect(out).not.toContain('Maple')
      expect(out).toHaveLength(text.length + 4)
      expect(out.split('\n')).toHaveLength(3)
    }
  )

  it.each([
    ['app.ts', 'const password = "abc123"', 'abc123'],
    ['app.ts', 'const dbPassword: string = "correct horse battery"', 'horse'],
    ['app.py', "API_TOKEN = 'quartz'", 'quartz'],
    ['app.json', '{ "password": "quartz" }', 'quartz'],
    ['app.yaml', 'password: correcthorse', 'correcthorse'],
    ['app.ini', 'db.password=correct horse', 'horse'],
  ])('is free of a value the detector would not look at, in %s: %s', (file, text, secret) => {
    const out = blankSecrets(text, file)
    expect(out).not.toContain(secret)
    expect(out).toHaveLength(text.length)
  })

  it('takes linear time on hostile text', () => {
    const started = performance.now()
    for (const part of ['a', 'password', 'password=', 'password: a', 'a.', 'password="\\']) blankSecrets(part.repeat(1_000_000 / part.length), 'a.yaml')
    expect(performance.now() - started).toBeLessThan(20_000)
  }, 60_000)

  it('keeps code that only handles a credential', () => {
    const code = 'const token = request.headers.authorization\nif (password === confirmation) save(password)\n'
    expect(blankSecrets(code, 'app.ts')).toBe(code)
  })
})

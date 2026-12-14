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
    ['deploy.sh', 'export DB_PASSWORD=quartz', 'quartz'],
    ['deploy.sh', 'run --password=quartz --verbose', 'quartz'],
    ['Dockerfile', 'ENV DB_PASSWORD quartz', 'quartz'],
    ['build/Dockerfile.prod', 'ARG DB_PASS=quartz', 'quartz'],
    ['app.py', 'password = b"quartz"', 'quartz'],
    ['app.py', 'password = """quartz"""', 'quartz'],
    ['app.cs', 'var password = @"quartz";', 'quartz'],
    ['compose.yml', 'command: password=quartz', 'quartz'],
    ['compose.yml', 'command: --password=quartz', 'quartz'],
    ['compose.yml', 'command: mysqld --password=quartz', 'quartz'],
    ['app.yaml', 'basicAuth: quartz', 'quartz'],
    ['README.md', 'The password: quartz (please change it)', 'quartz'],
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

  it.each([
    ['docs/login.md', 'Authentication: users sign in with SAML through the company portal'],
    ['docs/login.md', 'Author: Grace Hopper'],
    ['model.yaml', 'max_tokens: 4096'],
    ['model.yaml', 'tokenizer: wordpiece'],
    ['deploy.sh', 'TOKEN=$(get-token)'],
  ])('keeps what only sounds like a credential, in %s: %s', (file, text) => {
    expect(blankSecrets(text, file)).toBe(text)
  })

  it('keeps the sentence after a credential name in prose', () => {
    expect(blankSecrets('Token: a short string from the portal', 'a.md')).toContain('short string from the portal')
  })

  it('keeps code that only handles a credential', () => {
    const code = 'const token = request.headers.authorization\nif (password === confirmation) save(password)\n'
    expect(blankSecrets(code, 'app.ts')).toBe(code)
  })
})

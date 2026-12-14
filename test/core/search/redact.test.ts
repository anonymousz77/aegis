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

  it('keeps code that only handles a credential', () => {
    const code = 'const token = request.headers.authorization\nif (password === confirmation) save(password)\n'
    expect(blankSecrets(code, 'app.ts')).toBe(code)
  })
})

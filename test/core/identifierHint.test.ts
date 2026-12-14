import { describe, expect, it } from 'vitest'
import { identifierHint } from '../../src/core/secrets/contextFeatures'
import { extractCandidates } from '../../src/core/secrets/candidates'
import { featurize, FEATURE_NAMES } from '../../src/core/secrets/features'

/** `@` marks where the value starts. */
const hint = (code: string): string | null => identifierHint(code.replace('@', ''), code.indexOf('@'))

describe('identifierHint', () => {
  it.each([
    ['plain assignment', 'password = "@', 'password'],
    ['object key', '"password": "@', 'password'],
    ['Go short declaration', 'password := "@', 'password'],
    ['Go constant', 'const password = "@', 'password'],
    ['Python annotation', 'password: str = "@', 'password'],
    ['Rust constant', "static DB_PASSWORD: &'static str = \"@", 'DB_PASSWORD'],
    ['Rust reference type', 'const DB_PASSWORD: &str = "@', 'DB_PASSWORD'],
    ['Kotlin', 'private val password: String = "@', 'password'],
    ['TypeScript union', 'let password: string | null = "@', 'password'],
    ['C array', 'const char password[] = "@', 'password'],
    ['C macro', '#define DB_PASSWORD "@', 'DB_PASSWORD'],
    ['PHP and Ruby hash', "'password' => '@", 'password'],
    ['subscript', 'config["password"] = "@', 'password'],
    ['C# initializer', '["password"] = "@', 'password'],
    ['fallback value', "process.env.DB_PASSWORD || '@", 'DB_PASSWORD'],
    ['nullish fallback', "env.DB_PASSWORD ?? '@", 'DB_PASSWORD'],
    ['subscript fallback', "ENV['DB_PASSWORD'] || '@", 'DB_PASSWORD'],
    ['named setter', 'props.setProperty("db.password", "@', 'db.password'],
    ['lookup default', 'os.environ.setdefault("DB_PASSWORD", "@', 'DB_PASSWORD'],
    ['PHP define', "define('DB_PASSWORD', '@", 'DB_PASSWORD'],
    ['XML key and value', '<add key="DbPassword" value="@', 'DbPassword'],
    ['XML element', '<password>@', 'password'],
    ['XML element with attributes', '<entry key="db.password">@', 'db.password'],
    ['YAML name and value', '- name: DB_PASSWORD\n  value: "@', 'DB_PASSWORD'],
    ['command-line flag', 'mysql --password @', 'password'],
    ['command-line flag with equals', 'mysql --db-password=@', 'db-password'],
  ])('%s', (_, code, expected) => {
    expect(hint(code)).toBe(expected)
  })

  it.each([
    ['list element', '["token", "@'],
    ['plain argument', 'connect("@'],
    ['text of a sentence', 'the password "@'],
    ['shell redirect', 'cat password > @'],
    ['comparison', 'if (password > @'],
  ])('no identifier: %s', (_, code) => {
    expect(hint(code)).toBeNull()
  })
})

describe('what the identifier leads to', () => {
  const value = ['sun', 'shine', '2024!'].join('')
  const tokens = (text: string): string[] => extractCandidates(text).map((c) => c.token)

  it.each([
    ['Go', `password := "${value}"`],
    ['annotation', `password: str = "${value}"`],
    ['setter', `props.setProperty("db.password", "${value}");`],
    ['XML element', `<password>${value}</password>`],
    ['flag', `mysql --password ${value} -u root`],
  ])('a password is proposed: %s', (_, text) => {
    expect(tokens(text)).toEqual([value])
  })

  it('passwords in URLs: percent-encoded values are proposed, references are not', () => {
    const url = (p: string): string => `DATABASE_URL=postgres://admin:${p}@db.internal/app`
    for (const p of ['%24ecr3tPa55x', 'Secr3tPa55}', '$ecr3tPa55x1']) expect(tokens(url(p))).toContain(p)
    for (const p of ['${DB_PASSWORD}', '$DB_PASSWORD', '%(password)s', '<password>', '{password}', '{{password}}']) {
      expect(tokens(url(p))).not.toContain(p)
    }
  })

  const feature = (text: string, name: (typeof FEATURE_NAMES)[number], token: string): number => {
    const candidates = extractCandidates(text)
    const at = candidates.findIndex((c) => c.token === token)
    return featurize(text, '/repo/src/app.ts', candidates)[at][FEATURE_NAMES.indexOf(name)]
  }

  it('numbered names count as credential names', () => {
    const long = ['monkey', 'River88', 'Stone'].join('')
    for (const name of ['apiKey', 'apiKey2', 'password1', 'API_KEY_2', 'token12']) {
      expect(feature(`${name} = "${long}"`, 'ident_credential_tail', long), name).toBe(1)
    }
    for (const name of ['sha256', 'base64', 'utf8']) expect(feature(`${name} = "${long}"`, 'ident_credential_tail', long), name).toBe(0)
  })

  it('only tokens between a PEM header and its own footer are inside a block', () => {
    const body = 'MIIB'.repeat(12)
    const other = ['Zx8kQ2', 'Lm4Rt7', 'Vw9Yb3'].join('')
    const block = `-----BEGIN CERTIFICATE-----\nkey=${body}\n-----END CERTIFICATE-----\n`
    expect(feature(block, 'pem_public', body)).toBe(1)
    expect(feature(`const H = "-----BEGIN CERTIFICATE-----"\nconnect("${other}")`, 'pem_public', other)).toBe(0)
    const mixed = `const H = "-----BEGIN CERTIFICATE-----"\nconnect("${other}")\n${block}`
    expect(feature(mixed, 'pem_public', other)).toBe(0)
    expect(feature(mixed, 'pem_public', body)).toBe(1)
  })
})

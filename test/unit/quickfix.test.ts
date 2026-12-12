import { describe, expect, it } from 'vitest'
import {
  allowNextLineComment,
  appendDotenv,
  appendGitignore,
  dotenvKeys,
  envAccess,
  envReplacement,
  envVarName,
  gitignoreCoversEnv,
  literalSpan,
  pythonImportOsLine,
  toEnvName,
} from '../../src/extension/quickfix'

const KEY = ['sk', '_live_', 'Q'.repeat(24)].join('')

describe('toEnvName', () => {
  it.each([
    ['stripeKey', 'STRIPE_KEY'],
    ['stripeAPIKey', 'STRIPE_API_KEY'],
    ['api-key', 'API_KEY'],
    ['DB_PASSWORD', 'DB_PASSWORD'],
    ['config.github.token', 'TOKEN'],
    ['x', 'X'],
    ['2fa', '_2FA'],
  ])('%s → %s', (id, name) => {
    expect(toEnvName(id)).toBe(name)
  })
})

describe('envVarName', () => {
  it('derives the name from the identifier the literal is assigned to', () => {
    const line = `const stripeKey = "${KEY}"`
    expect(envVarName(line, line.indexOf(KEY), new Set())).toBe('STRIPE_KEY')
    const py = `    settings['githubToken'] = '${KEY}'`
    expect(envVarName(py, py.indexOf(KEY), new Set())).toBe('GITHUB_TOKEN')
    const obj = `  apiKey: "${KEY}",`
    expect(envVarName(obj, obj.indexOf(KEY), new Set())).toBe('API_KEY')
    const go = `var slackToken string = "${KEY}"`
    expect(envVarName(go, go.indexOf(KEY), new Set())).toBe('SLACK_TOKEN')
  })

  it('falls back to a generic name and keeps names unique', () => {
    const call = `connect("${KEY}")`
    expect(envVarName(call, call.indexOf(KEY), new Set())).toBe('AEGIS_SECRET')
    const line = `const stripeKey = "${KEY}"`
    expect(envVarName(line, line.indexOf(KEY), new Set(['STRIPE_KEY', 'STRIPE_KEY_2']))).toBe('STRIPE_KEY_3')
  })
})

describe('envAccess', () => {
  it.each([
    ['typescript', 'process.env.STRIPE_KEY'],
    ['javascriptreact', 'process.env.STRIPE_KEY'],
    ['python', 'os.environ["STRIPE_KEY"]'],
    ['go', 'os.Getenv("STRIPE_KEY")'],
    ['java', 'System.getenv("STRIPE_KEY")'],
    ['kotlin', 'System.getenv("STRIPE_KEY")'],
    ['ruby', 'ENV["STRIPE_KEY"]'],
    ['rust', 'std::env::var("STRIPE_KEY").expect("STRIPE_KEY must be set")'],
    ['csharp', 'Environment.GetEnvironmentVariable("STRIPE_KEY")'],
    ['php', "getenv('STRIPE_KEY')"],
    ['shellscript', '"${STRIPE_KEY}"'],
  ])('%s', (lang, expected) => {
    expect(envAccess(lang, 'STRIPE_KEY')).toBe(expected)
  })

  it('offers nothing for data formats', () => {
    for (const lang of ['json', 'yaml', 'dotenv', 'properties', 'plaintext']) expect(envAccess(lang, 'X')).toBeNull()
  })
})

describe('literalSpan', () => {
  it('widens the token to its enclosing quotes when it is the whole literal', () => {
    const line = `const k = "${KEY}"`
    const s = line.indexOf(KEY)
    expect(literalSpan(line, s, s + KEY.length)).toEqual({ start: s - 1, end: s + KEY.length + 1 })
  })

  it('keeps the token when it is only part of a literal', () => {
    const line = `const url = "https://user:${KEY}@host"`
    const s = line.indexOf(KEY)
    expect(literalSpan(line, s, s + KEY.length)).toBeNull()
  })
})

describe('envReplacement', () => {
  const apply = (lang: string, line: string): string | null => {
    const s = line.indexOf(KEY)
    const r = envReplacement(lang, line, s, s + KEY.length, 'K')
    return r && line.slice(0, r.start) + r.text + line.slice(r.end)
  }

  it('replaces a whole literal together with its prefix', () => {
    expect(apply('typescript', `const k = "${KEY}"`)).toBe('const k = process.env.K')
    expect(apply('python', `k = r"${KEY}"`)).toBe('k = os.environ["K"]')
    expect(apply('python', `k = f'${KEY}'`)).toBe('k = os.environ["K"]')
    expect(apply('csharp', `var k = @"${KEY}";`)).toBe('var k = Environment.GetEnvironmentVariable("K");')
  })

  it.each([
    ['python', `k = b"${KEY}"`, 'a str is not bytes'],
    ['python', `k = """${KEY}"""`, 'triple quotes'],
    ['typescriptreact', `<Api apiKey="${KEY}" />`, 'JSX attribute'],
    ['javascript', `  apiKey="${KEY}"`, 'JSX attribute on its own line'],
    ['typescript', `const m = { "${KEY}": 1 }`, 'object key'],
    ['typescript', 'const k = tag`' + KEY + '`', 'tagged template'],
    ['go', `const key = "${KEY}"`, 'Go constant'],
    ['rust', `static KEY: &str = "${KEY}";`, 'Rust static'],
    ['csharp', `private const string Key = "${KEY}";`, 'C# constant'],
    ['java', `@Value("${KEY}")`, 'Java annotation'],
    ['typescript', `const url = "https://u:${KEY}@h"`, 'embedded in a larger string'],
  ])('offers nothing where the result would not compile: %s %s (%s)', (lang, line) => {
    expect(apply(lang, line)).toBeNull()
  })

  it('follows shell quoting', () => {
    expect(apply('shellscript', `export K=${KEY}`)).toBe('export K="${K}"')
    expect(apply('shellscript', `K='${KEY}'`)).toBe('K="${K}"')
    expect(apply('shellscript', `curl -H "Authorization: Bearer ${KEY}"`)).toBe('curl -H "Authorization: Bearer ${K}"')
    expect(apply('shellscript', `curl -H 'Authorization: Bearer ${KEY}'`)).toBeNull()
  })
})

describe('allowNextLineComment', () => {
  it.each([
    ['typescript', '  ', '  // aegis-allow-next-line'],
    ['python', '', '# aegis-allow-next-line'],
    ['sql', '', '-- aegis-allow-next-line'],
    ['html', '\t', '\t<!-- aegis-allow-next-line -->'],
    ['dotenv', '', '# aegis-allow-next-line'],
    ['yaml', '    ', '    # aegis-allow-next-line'],
  ])('%s', (lang, indent, expected) => {
    expect(allowNextLineComment(lang, indent)).toBe(expected)
  })

  it('returns null where the format has no comments', () => {
    expect(allowNextLineComment('json', '')).toBeNull()
  })
})

describe('.env and .gitignore edits', () => {
  it('appends a variable, single-quoting anything outside a safe character set', () => {
    expect(appendDotenv(null, 'A', 'plain-Value_1.2/x:y@z+=,%')).toBe('A=plain-Value_1.2/x:y@z+=,%\n')
    expect(appendDotenv('X=1', 'A', 'has space#hash')).toBe("X=1\nA='has space#hash'\n")
    expect(appendDotenv('X=1\n', 'A', 'q"u$o`t(e)')).toBe(`X=1\nA='q"u$o\`t(e)'\n`)
  })

  it('double-quotes and escapes values containing a single quote or a newline', () => {
    expect(appendDotenv(null, 'A', "it's $HOME `x` \\ \"q\"")).toBe('A="it\'s \\$HOME \\`x\\` \\\\ \\"q\\""\n')
    expect(appendDotenv(null, 'A', 'line1\nline2')).toBe('A="line1\\nline2"\n')
  })

  it('reads existing keys, ignoring comments and export prefixes', () => {
    expect(dotenvKeys('# c\nA=1\nexport B=2\n  C = 3\n')).toEqual(new Set(['A', 'B', 'C']))
  })

  it('knows when .env is already ignored', () => {
    expect(gitignoreCoversEnv('node_modules/\n.env\n')).toBe(true)
    expect(gitignoreCoversEnv('/.env')).toBe(true)
    expect(gitignoreCoversEnv('.env*')).toBe(true)
    expect(gitignoreCoversEnv('**/.env*')).toBe(true)
    expect(gitignoreCoversEnv('*.env')).toBe(false) // matches "x.env", not ".env" on every git version
    expect(gitignoreCoversEnv('.env.*')).toBe(false) // .env.local, not .env
    expect(gitignoreCoversEnv('.envrc\n# .env\n')).toBe(false)
    // Last matching line wins; a negation un-ignores.
    expect(gitignoreCoversEnv('.env\n!.env\n')).toBe(false)
    expect(gitignoreCoversEnv('.env*\n!/.env\n')).toBe(false)
    expect(gitignoreCoversEnv('!.env\n.env\n')).toBe(true)
    // Any other negation after the match, and leading spaces (significant to git), fail closed.
    expect(gitignoreCoversEnv('.env\n!.e*\n')).toBe(false)
    expect(gitignoreCoversEnv('  .env\n')).toBe(false)
    expect(appendGitignore('dist')).toBe('dist\n.env\n')
    expect(appendGitignore(null)).toBe('.env\n')
  })
})

describe('pythonImportOsLine', () => {
  it('returns where to add "import os", or null when os is already imported', () => {
    expect(pythonImportOsLine('import os\nx = 1\n')).toBeNull()
    expect(pythonImportOsLine('from os import environ\n')).toBe(0)
    expect(pythonImportOsLine('x = 1\n')).toBe(0)
    expect(pythonImportOsLine('#!/usr/bin/env python\nx = 1\n')).toBe(1)
    expect(pythonImportOsLine('#!/usr/bin/env python\nfrom __future__ import annotations\nx = 1\n')).toBe(2)
    // An import inside a function does not bind the name at module level.
    expect(pythonImportOsLine('def f():\n    import os\nk = 1\n')).toBe(0)
    expect(pythonImportOsLine('from __future__ import (\n    annotations,\n)\nx = 1\n')).toBe(3)
  })
})

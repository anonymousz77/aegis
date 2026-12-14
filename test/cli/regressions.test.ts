import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { gitEnv, hooksDir, stagedFiles } from '../../src/cli/git'
import { installHook } from '../../src/cli/hook'
import { isPemBodyLine } from '../../src/cli/history'
import { main, type CliIo } from '../../src/cli/main'
import { fingerprintSalt, normalizeRemote } from '../../src/cli/salt'
import { loadCliStage2 } from '../../src/cli/stage2'
import { newSalt, parseBaseline } from '../../src/core/baseline'
import { fullCoverage, MAX_SCAN_BYTES, type Coverage } from '../../src/core/coverage'
import { writeFileAtomic } from '../../src/runtime/fsutil'

/** Behaviour that a code review of the first CLI version found broken. */

// Assembled from parts so no scanner (or push protection) sees a literal token.
const PAT = ['ghp', '_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5'].join('')
const PAT2 = ['ghp', '_', 'Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Jh1Gf0Ed9Cb8A'].join('')
const pem = (c: string): string => {
  const label = ['RSA', 'PRIVATE', 'KEY'].join(' ')
  const body = Array.from({ length: 4 }, (_, i) => `${c}${i}aB3x9Qw7Lm2Kp5Rt8Yu1Io4Zc6Vn0Bd`.repeat(2).slice(0, 64)).join('\n')
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`
}

let repo: string
const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, encoding: 'utf8' })
const write = (rel: string, data: string | Buffer): void => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
  fs.writeFileSync(path.join(repo, rel), data)
}
const commit = (msg: string): void => {
  git('add', '-A')
  git('commit', '-q', '-m', msg)
}

async function runIn(cwd: string, argv: string[], over: Partial<CliIo> = {}): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  const code = await main(argv, { cwd, stdout: (s) => (out += s), stderr: (s) => (err += s), color: false, env: {}, ...over })
  return { code, out, err }
}
const run = (...argv: string[]): Promise<{ code: number; out: string; err: string }> => runIn(repo, argv)

beforeEach(() => {
  fs.mkdirSync(path.join(process.cwd(), '.vitest-tmp'), { recursive: true })
  repo = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'reg-')))
  git('init', '-q', '-b', 'main')
  git('config', 'core.autocrlf', 'false')
  write('README.md', '# demo\n')
  commit('init')
})
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }))

describe('staged scan', () => {
  it('ignores submodule entries, which have no blob', async () => {
    const inner = path.join(repo, 'inner-src')
    fs.mkdirSync(inner)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: inner })
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: inner })
    git('add', 'inner-src') // recorded as a gitlink (mode 160000)
    write('a.ts', 'const a = 1\n')
    git('add', 'a.ts')
    expect(await stagedFiles(repo)).toEqual(['a.ts'])
    expect((await run('scan', '--staged')).code).toBe(0)
  }, 30_000)

  it('reports a private key whose body was replaced while its BEGIN line stayed', async () => {
    write('key.pem', pem('A'))
    commit('old key')
    write('key.pem', pem('B'))
    git('add', '-A')
    const r = await run('scan', '--staged')
    expect(r.code).toBe(1)
    expect(r.out).toContain('[private-key]')
  }, 30_000)
})

describe('history scan', () => {
  it('finds both the old and the rotated private key', async () => {
    write('key.pem', pem('A'))
    commit('old key')
    write('key.pem', pem('B'))
    commit('new key')
    const r = await run('scan', '--history', '--format', 'json')
    const keys = (JSON.parse(r.out) as { findings: Array<{ ruleId: string }> }).findings.filter((f) => f.ruleId === 'private-key')
    expect(keys).toHaveLength(2)
  }, 30_000)

  it('does not let an allow-next-line marker leak into the next hunk', async () => {
    const filler = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i}`)
    write('a.ts', [`const old = "${PAT}"`, ...filler, ''].join('\n'))
    commit('base')
    write('a.ts', ['// aegis-allow-next-line', `const old = "${PAT}"`, ...filler, `const fresh = "${PAT2}"`, ''].join('\n'))
    commit('allow old, leak new')
    const r = await run('scan', '--history', '--format', 'json', '--since', '1 hour ago')
    const lines = (JSON.parse(r.out) as { findings: Array<{ line: number }> }).findings.map((f) => f.line)
    expect(lines).toContain(43)
  }, 30_000)

  it('treats binary and large additions like every other mode', async () => {
    write('i.png', Buffer.from(`\u0000\u0001\n"${PAT}"\n`))
    commit('binary')
    expect((await run('scan', '--history')).code).toBe(0)
    write('big.txt', `${'x'.repeat(3000)}\n"${PAT}"\n`)
    commit('big')
    expect((await run('scan', '--history', '--max-file-size', '1024')).code).toBe(1)
  }, 30_000)
})

describe('nothing is skipped silently', () => {
  it('states which files were skipped or checked less closely, and finds vendor formats in large ones', async () => {
    write('i.png', Buffer.from([0, 1, 2]))
    write('big.txt', `${'x '.repeat(2000)}\n"${PAT}"\n`)
    const r = await run('scan', '--max-file-size', '1024', '--verbose')
    expect(r.code).toBe(1)
    expect(r.out).toContain('1 binary file skipped · 1 file over 1 KB checked with the vendor rules only')
    expect(r.err).toContain('skipped i.png: binary')
    expect(r.err).toContain('checked big.txt with the vendor rules only')
    git('add', '-A')
    expect((await run('scan', '--staged', '--max-file-size', '1024')).out).toContain('1 file over 1 KB checked with the vendor rules only')
    commit('both')
    const h = await run('scan', '--history', '--max-file-size', '1024', '--format', 'json')
    const { stats } = JSON.parse(h.out) as { stats: { coverage: Coverage } }
    expect(stats.coverage).toEqual({ ...fullCoverage(), binary: 1, rulesOnly: 1 })
  }, 30_000)

  it('names a file that is too large to read, in the summary and with --verbose', async () => {
    write('a.ts', 'const a = 1\n')
    fs.closeSync(fs.openSync(path.join(repo, 'dump.sql'), 'w'))
    fs.truncateSync(path.join(repo, 'dump.sql'), MAX_SCAN_BYTES + 1)
    const r = await run('scan', '--verbose')
    expect(r.out).toContain('1 file over 16 MB NOT scanned')
    expect(r.err).toContain(`NOT scanned dump.sql: ${MAX_SCAN_BYTES + 1} bytes`)
  }, 30_000)

  it('fails instead of deciding without a damaged model', async () => {
    write('a.ts', 'const a = 1\n')
    const loadStage2 = (): Promise<null> => loadCliStage2(path.join(repo, 'no-such-folder'), 'f'.repeat(64)) as Promise<null>
    const r = await runIn(repo, ['scan'], { loadStage2 })
    expect(r.code).toBe(2)
    expect(r.err).toMatch(/^aegis: the stage-2 model cannot be used: .*--no-stage2/)
    expect((await runIn(repo, ['scan', '--no-stage2'], { loadStage2 })).code).toBe(0)
  }, 30_000)

  it('scans a text file whose late NUL byte does not make it binary', async () => {
    write('late.txt', `${'words and more words\n'.repeat(500)}\u0000\n"${PAT}"\n`)
    commit('late nul')
    expect((await run('scan')).code).toBe(1)
    expect((await run('scan', '--history')).code).toBe(1)
  }, 30_000)

  it('finds secrets placed in a fingerprint file, staged or committed, whatever the working tree holds', async () => {
    await run('baseline', 'create')
    const file = path.join(repo, '.aegis-baseline.json')
    const clean = fs.readFileSync(file, 'utf8')
    write('.aegis-baseline.json', clean.replace('"version": 1,', `"version": 1, "note": "${PAT}",`))
    git('add', '-A')
    write('.aegis-baseline.json', clean)
    expect((await run('scan', '--staged')).code).toBe(1)
    git('commit', '-q', '-m', 'hidden')
    expect((await run('scan', '--history')).code).toBe(1)
  }, 30_000)

  it('matches PEM body lines in linear time', () => {
    const started = performance.now()
    expect(isPemBodyLine(`${'+'.repeat(200_000)}!`)).toBe(false)
    expect(isPemBodyLine(`"${'Ab1+'.repeat(16)}\\n" +`)).toBe(true)
    expect(performance.now() - started).toBeLessThan(200)
  })
})

describe('paths and fingerprint files', () => {
  it('fails on a path that does not exist instead of reporting a clean scan', async () => {
    for (const argv of [['scan', 'scr'], ['scan', '--staged', 'scr'], ['scan', '--history', 'scr'], ['baseline', 'create', 'scr']]) {
      const r = await run(...argv)
      expect([argv.join(' '), r.code]).toEqual([argv.join(' '), 2])
      expect(r.err).toMatch(/scr/)
    }
  }, 30_000)

  it('baseline update <path> keeps the accepted findings of other paths', async () => {
    write('a.ts', `const a = "${PAT}"\n`)
    write('d/b.ts', `const b = "${PAT2}"\n`)
    await run('baseline', 'create')
    write('d/b.ts', 'const b = 1\n')
    expect((await run('baseline', 'update', 'd')).code).toBe(0)
    const b = parseBaseline(JSON.parse(fs.readFileSync(path.join(repo, '.aegis-baseline.json'), 'utf8')))
    expect(b.findings.map((f) => f.file)).toEqual(['a.ts'])
    expect((await run('scan', '--fail-on', 'low')).code).toBe(0)
  }, 30_000)

  it('never reports its own baseline file', async () => {
    write('a.ts', `const a = "${PAT}"\n`)
    await run('baseline', 'create')
    expect((await run('scan', '--fail-on', 'low')).code).toBe(0)
    commit('baseline')
    expect((await run('scan', '--history', '--fail-on', 'low')).code).toBe(0)
  }, 30_000)

  it('resolves an explicit --baseline against the working directory', async () => {
    write('sub/a.ts', `const a = "${PAT}"\n`)
    const sub = path.join(repo, 'sub')
    expect((await runIn(sub, ['baseline', 'create', '--baseline', 'my.json'])).code).toBe(0)
    expect(fs.existsSync(path.join(sub, 'my.json'))).toBe(true)
    expect((await runIn(sub, ['scan', '--baseline', 'my.json'])).code).toBe(0)
  }, 30_000)

  it('loads the stage-2 model for baseline commands exactly like for scans', async () => {
    let loads = 0
    const loadStage2 = async (): Promise<null> => {
      loads++
      return null
    }
    await runIn(repo, ['baseline', 'create'], { loadStage2 })
    expect(loads).toBe(1)
    await runIn(repo, ['baseline', 'update', '--no-stage2'], { loadStage2 })
    expect(loads).toBe(1)
  }, 30_000)
})

describe('fingerprint salt', () => {
  it('is the same in a shallow clone, a full clone and over any transport', async () => {
    const urls = [
      'https://github.com/Acme/App.git',
      'https://user:token@github.com/acme/app',
      'git@github.com:acme/app.git',
      'ssh://git@github.com:22/acme/app/',
    ]
    expect(new Set(urls.map(normalizeRemote))).toEqual(new Set(['github.com/acme/app']))
    git('remote', 'add', 'origin', urls[0])
    const before = await fingerprintSalt(repo)
    write('b.ts', 'x\n')
    commit('more')
    expect(await fingerprintSalt(repo)).toBe(before)
    expect(await fingerprintSalt(null)).toMatch(/^[0-9a-f]{64}$/)
  }, 30_000)

  it('uses an injected random source, so it works where Web Crypto is not global (Node 18)', () => {
    expect(newSalt((n) => new Uint8Array(n).fill(7))).toBe('07'.repeat(32))
  })
})

describe('hook installer', () => {
  it('refuses to insert shell code into a hook written for another interpreter', () => {
    const dir = path.join(repo, '.git', 'hooks')
    fs.mkdirSync(dir, { recursive: true })
    for (const shebang of ['#!/usr/bin/env python3', '#!/usr/bin/env node', '#!/usr/bin/perl']) {
      fs.writeFileSync(path.join(dir, 'pre-commit'), `${shebang}\nprint("x")\n`)
      expect(() => installHook(dir, { failOn: 'high' })).toThrow(/not a shell script/)
    }
    for (const shebang of ['#!/bin/sh', '#!/usr/bin/env bash', '#! /bin/zsh', '#!/usr/bin/env -S bash -e']) {
      fs.writeFileSync(path.join(dir, 'pre-commit'), `${shebang}\necho x\n`)
      expect(installHook(dir, { failOn: 'high' })).toBe('chained')
    }
  })

  it('installs next to husky v9 generated files, not into them', async () => {
    git('config', 'core.hooksPath', '.husky/_')
    expect(await hooksDir(repo)).toBe(path.join(repo, '.husky'))
  })
})

describe('environment', () => {
  it('asks git for untranslated messages, which the CLI matches on', () => {
    expect(gitEnv()).toMatchObject({ LC_ALL: 'C', LANGUAGE: '' })
  })

  it.skipIf(process.platform === 'win32')('writes to a device instead of replacing it', () => {
    const fifo = path.join(os.tmpdir(), `aegis-null-${process.pid}`)
    fs.symlinkSync('/dev/null', fifo)
    try {
      writeFileAtomic('/dev/null', 'x')
      expect(fs.statSync('/dev/null').isCharacterDevice()).toBe(true)
    } finally {
      fs.rmSync(fifo, { force: true })
    }
  })

  it('pins the action to the CLI version it was released with', () => {
    const action = fs.readFileSync(path.join(process.cwd(), 'action.yml'), 'utf8')
    const cli = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'cli', 'package.json'), 'utf8')) as { version: string }
    expect(/ {2}version:\n {4}description:[^\n]*\n {4}default: '?([^'\n]+)'?\n/.exec(action)?.[1]).toBe(cli.version)
  })
})

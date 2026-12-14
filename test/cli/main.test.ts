import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { main, type CliIo } from '../../src/cli/main'
import { parseBaseline } from '../../src/core/baseline'

// Assembled from parts so no scanner (or push protection) sees a literal token.
const PAT = ['ghp', '_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5'].join('')
const PAT2 = ['ghp', '_', 'Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Jh1Gf0Ed9Cb8A'].join('')

let repo: string
const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, encoding: 'utf8' })
const write = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
  fs.writeFileSync(path.join(repo, rel), text)
}

async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  const io: CliIo = { cwd: repo, stdout: (s) => (out += s), stderr: (s) => (err += s), color: false, env: {} }
  const code = await main(argv, io)
  return { code, out, err }
}

beforeEach(() => {
  fs.mkdirSync(path.join(process.cwd(), '.vitest-tmp'), { recursive: true })
  repo = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'cli-')))
  git('init', '-q', '-b', 'main')
  git('config', 'core.autocrlf', 'false')
  write('README.md', '# demo\n')
  write('src/app.ts', `export const token = "${PAT}"\n`)
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
})
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }))

describe('aegis scan', () => {
  it('prints the help behind a command too, unless it is the name of a file', async () => {
    for (const command of ['scan', 'baseline', 'hook']) {
      for (const flag of ['--help', '-h']) expect(await run(command, flag)).toMatchObject({ code: 0, out: expect.stringContaining('aegis scan'), err: '' })
    }
    expect((await run('scan', '--', '--help')).code).toBe(2)
  })

  it('reports a secret with a masked preview and exits 1', async () => {
    const r = await run('scan')
    expect(r.code).toBe(1)
    expect(r.out).toContain('src/app.ts:1:23  high')
    expect(r.out).toContain('[github-pat]')
    expect(r.out + r.err).not.toContain(PAT)
  })

  it('exits 0 below the --fail-on threshold and with --fail-on never', async () => {
    expect((await run('scan', '--fail-on', 'never')).code).toBe(0)
    write('src/app.ts', 'export const x = 1\n')
    expect((await run('scan')).code).toBe(0)
  })

  it('writes SARIF to --output and keeps stdout for the summary', async () => {
    const r = await run('scan', '--format', 'sarif', '--output', 'out/aegis.sarif')
    const sarif = JSON.parse(fs.readFileSync(path.join(repo, 'out', 'aegis.sarif'), 'utf8'))
    expect(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe('src/app.ts')
    expect(r.err).toContain('1 finding')
    expect(fs.readFileSync(path.join(repo, 'out', 'aegis.sarif'), 'utf8')).not.toContain(PAT)
  })

  it('limits the scan to the given paths', async () => {
    expect((await run('scan', 'README.md')).code).toBe(0)
  })

  it('accepts existing findings via the baseline and catches new ones', async () => {
    const created = await run('baseline', 'create')
    expect(created.code).toBe(0)
    const baseline = fs.readFileSync(path.join(repo, '.aegis-baseline.json'), 'utf8')
    expect(baseline).not.toContain(PAT)
    expect(parseBaseline(JSON.parse(baseline)).findings).toHaveLength(1)
    expect((await run('scan')).code).toBe(0)

    write('src/more.ts', `const t = "${PAT2}"\n`)
    const again = await run('scan')
    expect(again.code).toBe(1)
    expect(again.out).toContain('src/more.ts')
    expect(again.out).not.toContain('src/app.ts')
  })

  it('refuses to overwrite a baseline on create, and update keeps the salt', async () => {
    await run('baseline', 'create')
    const before = parseBaseline(JSON.parse(fs.readFileSync(path.join(repo, '.aegis-baseline.json'), 'utf8')))
    const again = await run('baseline', 'create')
    expect(again.code).toBe(2)
    expect(again.err).toMatch(/already exists/)
    write('src/more.ts', `const t = "${PAT2}"\n`)
    expect((await run('baseline', 'update')).code).toBe(0)
    const after = parseBaseline(JSON.parse(fs.readFileSync(path.join(repo, '.aegis-baseline.json'), 'utf8')))
    expect(after.salt).toBe(before.salt)
    expect(after.findings).toHaveLength(2)
  })

  it('rejects an invalid baseline file instead of silently ignoring it', async () => {
    write('.aegis-baseline.json', '{"version": 9}')
    const r = await run('scan')
    expect(r.code).toBe(2)
    expect(r.err).toMatch(/invalid baseline/)
  })

  it('--staged scans only lines added in the index', async () => {
    expect((await run('scan', '--staged')).code).toBe(0) // nothing staged
    write('src/app.ts', `export const token = "${PAT}"\nexport const other = "${PAT2}"\n`)
    git('add', 'src/app.ts')
    write('src/app.ts', 'unstaged edits are not scanned\n')
    const r = await run('scan', '--staged')
    expect(r.code).toBe(1)
    expect(r.out).toContain('src/app.ts:2:')
    expect(r.out).not.toContain('src/app.ts:1:')
  })

  it('--history warns when the clone is shallow (older commits are not scanned)', async () => {
    write('src/app.ts', 'export const token = process.env.TOKEN\n')
    git('commit', '-q', '-am', 'remove secret')
    const shallow = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'shallow-')))
    try {
      fs.rmSync(shallow, { recursive: true })
      execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo.split(path.sep).join('/')}`, shallow])
      let err = ''
      const code = await main(['scan', '--history'], { cwd: shallow, stdout: () => undefined, stderr: (s) => (err += s), color: false, env: {} })
      expect(code).toBe(0)
      expect(err).toMatch(/shallow clone/)
    } finally {
      fs.rmSync(shallow, { recursive: true, force: true })
    }
  })

  it('--history finds a secret that was later removed', async () => {
    write('src/app.ts', 'export const token = process.env.TOKEN\n')
    git('commit', '-q', '-am', 'remove secret')
    expect((await run('scan')).code).toBe(0)
    const r = await run('scan', '--history', '--format', 'json')
    expect(r.code).toBe(1)
    const parsed = JSON.parse(r.out)
    expect(parsed.stats.commits).toBe(2)
    expect(parsed.findings).toHaveLength(1)
    expect(parsed.findings[0]).toMatchObject({ file: 'src/app.ts', line: 1, ruleId: 'github-pat' })
    expect(parsed.findings[0].commit).toMatch(/^[0-9a-f]{40}$/)
  })

  it('skips binary and oversized files', async () => {
    write('bin.dat', `\u0000\u0001${PAT}`)
    write('big.txt', `${'x'.repeat(2048)}\n${PAT2}\n`)
    const r = await run('scan', 'bin.dat', 'big.txt', '--max-file-size', '1024')
    expect(r.code).toBe(0)
  })

  it('says what git ignores, and scans an ignored file that is named', async () => {
    write('.gitignore', '.env\nbuild/\n')
    write('.env', `TOKEN=${PAT2}\n`)
    write('build/a.js', `const t = "${PAT2}"\n`)
    write('build/b.js', 'x\n')
    fs.mkdirSync(path.join(repo, 'inner'))
    execFileSync('git', ['init', '-q'], { cwd: path.join(repo, 'inner') })
    write('inner/c.js', `const t = "${PAT2}"\n`)

    const all = await run('scan', '--verbose')
    expect(all.out).not.toContain('.env:')
    expect(all.out).toContain('3 ignored or linked paths left out')
    for (const line of ['left out .env: ignored by git', 'left out build/: ignored by git', 'left out inner/: a repository of its own']) expect(all.err).toContain(line)

    const named = await run('scan', '.env')
    expect(named.code).toBe(1)
    expect(named.out).toContain('.env:1')
    expect(named.out).not.toContain('left out')
    expect((await run('scan', 'build')).out).toContain('1 ignored or linked path left out')
  })

  it('scans a named file deep inside an ignored folder, and keeps it accepted', async () => {
    write('.gitignore', 'build/\n')
    write('build/a/b/c.js', `const t = "${PAT2}"\n`)
    const named = await run('scan', 'build/a/b/c.js')
    expect(named).toMatchObject({ code: 1, err: '' })
    expect(named.out).not.toContain('left out')
    const folder = await run('scan', 'build/a/b')
    expect(folder.code).toBe(0)
    expect(folder.out).toContain('1 ignored or linked path left out')

    expect((await run('baseline', 'create')).code).toBe(0)
    expect((await run('baseline', 'update', 'build/a/b/c.js')).code).toBe(0)
    expect((await run('baseline', 'update')).code).toBe(0)
    expect((await run('scan', 'build/a/b/c.js')).code).toBe(0)
    // Scanned again and clean: no longer accepted, although its folder is left out.
    write('build/a/b/c.js', 'x\n')
    expect((await run('baseline', 'update', '.', 'build/a/b/c.js')).code).toBe(0)
    expect(fs.readFileSync(path.join(repo, '.aegis-baseline.json'), 'utf8')).not.toContain('build/a/b/c.js')
  })

  it('never passes a folder typed in other letter case as clean', async () => {
    write('src/deep/key.js', `const t = "${PAT2}"\n`)
    const r = await run('scan', 'SRC/Deep')
    // Found where the disk ignores case, no such folder where it does not.
    expect(r.code).toBe(fs.existsSync(path.join(repo, 'SRC')) ? 1 : 2)
    if (r.code === 1) expect(r.out).toContain('src/deep/key.js:1')
  })

  it.skipIf(!['win32', 'darwin'].includes(process.platform))('finds files that git remembers in another letter case than the disk', async () => {
    write('Lib/key.js', `const t = "${PAT2}"\n`)
    execFileSync('git', ['add', 'Lib/key.js'], { cwd: repo })
    fs.renameSync(path.join(repo, 'Lib'), path.join(repo, 'tmp'))
    fs.renameSync(path.join(repo, 'tmp'), path.join(repo, 'lib'))
    for (const args of [['lib'], ['Lib'], ['lib/key.js'], ['Lib/key.js'], ['--staged', 'lib'], ['--staged', 'Lib/key.js']]) {
      const r = await run('scan', '--format', 'json', ...args)
      expect({ args, code: r.code, findings: JSON.parse(r.out).findings.length }).toEqual({ args, code: 1, findings: 1 })
    }
  })

  it.skipIf(!['win32', 'darwin'].includes(process.platform))('finds old commits under the letter case that was typed', async () => {
    const git = (...args: string[]): unknown => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, stdio: 'ignore' })
    write('Lib/key.js', `const t = "${PAT2}"\n`)
    git('add', 'Lib/key.js')
    git('commit', '-m', 'add')
    write('Lib/key.js', 'x\n')
    git('commit', '-am', 'remove')
    git('mv', 'Lib', 'tmp')
    git('mv', 'tmp', 'lib')
    git('commit', '-m', 'rename')
    const r = await run('scan', '--history', '--format', 'json', 'Lib')
    expect(JSON.parse(r.out).findings.map((f: { file: string }) => f.file)).toEqual(['Lib/key.js'])
  })

  it('refuses a hook it cannot extend without a stack trace', async () => {
    fs.mkdirSync(path.join(repo, '.git', 'hooks'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/usr/bin/env python3\nprint(1)\n')
    const r = await run('hook', 'install')
    expect(r.code).toBe(2)
    expect(r.err).toMatch(/^aegis: /)
    expect(r.err).not.toContain('    at ')
  })

  it('counts a folder in which git ignores every file once', async () => {
    write('.gitignore', '*.log\n')
    write('only/a.log', 'x\n')
    write('only/b.log', 'x\n')
    expect((await run('scan')).out).toContain('1 ignored or linked path left out')
  })

  it('scans a directory that is not a git repository', async () => {
    // Outside the project checkout, so no enclosing repository is found.
    const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-plain-')))
    try {
      fs.mkdirSync(path.join(plain, 'src'))
      fs.mkdirSync(path.join(plain, 'node_modules', 'pkg'), { recursive: true })
      fs.writeFileSync(path.join(plain, 'src', 'app.ts'), `export const token = "${PAT}"\n`)
      fs.writeFileSync(path.join(plain, 'node_modules', 'pkg', 'index.js'), `const t = "${PAT2}"\n`)
      let out = ''
      const io: CliIo = { cwd: plain, stdout: (s) => (out += s), stderr: () => undefined, color: false, env: {} }
      const code = await main(['scan', '--format', 'json'], io)
      expect(code).toBe(1)
      expect(JSON.parse(out).findings.map((f: { file: string }) => f.file)).toEqual(['src/app.ts'])
      expect(JSON.parse(out).stats.coverage.leftOut).toBe(1)
    } finally {
      fs.rmSync(plain, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('replaces a symlinked baseline instead of writing through it', async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-victim-')))
    try {
      const victim = path.join(outside, 'victim.json')
      await run('baseline', 'create')
      fs.copyFileSync(path.join(repo, '.aegis-baseline.json'), victim)
      const before = fs.readFileSync(victim, 'utf8')
      fs.rmSync(path.join(repo, '.aegis-baseline.json'))
      fs.symlinkSync(victim, path.join(repo, '.aegis-baseline.json'))
      write('src/more.ts', `const t = "${PAT2}"\n`)
      expect((await run('baseline', 'update')).code).toBe(0)
      expect(fs.readFileSync(victim, 'utf8')).toBe(before)
      expect(fs.lstatSync(path.join(repo, '.aegis-baseline.json')).isSymbolicLink()).toBe(false)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('escapes control characters in file names printed on stderr', async () => {
    write('evil\u001b[2Jname.bin', `\u0000${PAT}`)
    const r = await run('scan', '--verbose')
    expect(r.err).toContain('evil\\x1b[2Jname.bin')
    expect(r.err).not.toContain('\u001b')
  })

  it.skipIf(process.platform === 'win32')('refuses writes redirected out of the repository by a symlinked directory', async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-outside-')))
    try {
      fs.symlinkSync(outside, path.join(repo, 'reports'))
      const r = await run('scan', '--format', 'sarif', '--output', 'reports/x.sarif')
      expect(r.code).toBe(2)
      expect(r.err).toMatch(/symbolic link/)

      fs.symlinkSync(outside, path.join(repo, '.husky'))
      git('config', 'core.hooksPath', '.husky')
      expect((await run('hook', 'install')).code).toBe(2)
      expect(fs.readdirSync(outside)).toEqual([])
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('aegis hook / version / usage', () => {
  it('installs and removes the pre-commit hook', async () => {
    expect((await run('hook', 'install')).code).toBe(0)
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit')
    expect(fs.readFileSync(hook, 'utf8')).toContain('scan --staged --fail-on medium')
    expect((await run('hook', 'uninstall')).code).toBe(0)
    expect(fs.existsSync(hook)).toBe(false)
  })

  it('prints the version', async () => {
    const r = await run('--version')
    expect(r.code).toBe(0)
    expect(r.out.trim()).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('exits 2 with usage on bad arguments', async () => {
    for (const argv of [['scan', '--format', 'xml'], ['scan', '--staged', '--history'], ['frobnicate'], ['scan', '--fail-on', 'urgent']]) {
      const r = await run(...argv)
      expect(r.code).toBe(2)
      expect(r.err).toMatch(/usage|aegis/i)
    }
  })
})

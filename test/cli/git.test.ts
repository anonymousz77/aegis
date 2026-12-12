import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  gitBinary,
  hooksDir,
  listFiles,
  repoRoot,
  rootCommit,
  stagedAddedLines,
  stagedBlob,
  stagedFiles,
  streamHistory,
} from '../../src/cli/git'
import type { FileAdditions } from '../../src/cli/gitdiff'

let repo: string
const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, encoding: 'utf8' })

beforeAll(() => {
  fs.mkdirSync(path.join(process.cwd(), '.vitest-tmp'), { recursive: true })
  repo = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'git-')))
  git('init', '-q', '-b', 'main')
  git('config', 'core.autocrlf', 'false')
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\n')
  fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\n')
  fs.mkdirSync(path.join(repo, 'dir with space'))
  fs.writeFileSync(path.join(repo, 'dir with space', 'café.env'), 'K=1\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'first')
  fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\nthree\n')
  git('commit', '-q', '-am', 'second')
  fs.writeFileSync(path.join(repo, 'ignored.txt'), 'x')
  fs.writeFileSync(path.join(repo, 'untracked.ts'), 'u')
})

afterAll(() => fs.rmSync(repo, { recursive: true, force: true }))

describe('git helpers', () => {
  it('finds the repository root from a subdirectory, and null outside a repo', async () => {
    expect(await repoRoot(path.join(repo, 'dir with space'))).toBe(repo.replace(/\\/g, '/'))
    expect(await repoRoot(path.parse(repo).root)).toBeNull()
  })

  it('lists tracked and untracked files but not ignored ones', async () => {
    expect((await listFiles(repo, [])).sort()).toEqual(['.gitignore', 'a.ts', 'dir with space/café.env', 'untracked.ts'])
    expect(await listFiles(repo, ['dir with space'])).toEqual(['dir with space/café.env'])
  })

  it('reads staged content and the added line numbers of the staged diff', async () => {
    fs.writeFileSync(path.join(repo, 'a.ts'), 'one\nTWO\nthree\nfour\n')
    git('add', 'a.ts')
    fs.writeFileSync(path.join(repo, 'a.ts'), 'working tree only\n')
    expect(await stagedFiles(repo)).toEqual(['a.ts'])
    expect((await stagedBlob(repo, 'a.ts')).toString('utf8')).toBe('one\nTWO\nthree\nfour\n')
    expect(await stagedAddedLines(repo)).toEqual(new Map([['a.ts', new Set([2, 4])]]))
    git('checkout', '-q', 'HEAD', '--', 'a.ts')
  })

  it('streams added lines of every commit, newest first', async () => {
    const seen: FileAdditions[] = []
    const commits = await streamHistory(repo, {}, (f) => seen.push(f))
    expect(commits).toBe(2)
    expect(seen.map((f) => [f.file, f.lines.map((l) => l.line)])).toEqual([
      ['a.ts', [3]],
      ['.gitignore', [1]],
      ['a.ts', [1, 2]],
      ['dir with space/café.env', [1]],
    ])
    expect(seen[0].commit).toMatch(/^[0-9a-f]{40}$/)
  })

  it('stops the history walk when aborted', async () => {
    const ac = new AbortController()
    ac.abort()
    await expect(streamHistory(repo, { signal: ac.signal }, () => undefined)).rejects.toThrow(/abort/i)
  })

  it('reports the root commit and the hooks directory (honouring core.hooksPath)', async () => {
    expect(await rootCommit(repo)).toMatch(/^[0-9a-f]{40}$/)
    expect(await hooksDir(repo)).toBe(path.join(repo, '.git', 'hooks'))
    git('config', 'core.hooksPath', '.husky')
    expect(await hooksDir(repo)).toBe(path.join(repo, '.husky'))
    git('config', '--unset', 'core.hooksPath')
  })
})

describe('hardening against hostile repositories', () => {
  let r: string
  const g = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: r, encoding: 'utf8' })
  const put = (rel: string, data: string): void => {
    fs.mkdirSync(path.dirname(path.join(r, rel)), { recursive: true })
    fs.writeFileSync(path.join(r, rel), data)
  }

  beforeAll(() => undefined)
  afterAll(() => undefined)

  function fresh(): void {
    r = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'hostile-')))
    g('init', '-q', '-b', 'main')
    g('config', 'core.autocrlf', 'false')
    put('base.txt', 'base\n')
    g('add', '-A')
    g('commit', '-q', '-m', 'base')
  }

  it('never runs a git binary planted in the scanned directory', async () => {
    fresh()
    put(process.platform === 'win32' ? 'git.exe' : 'git', 'not a real git')
    const resolved = gitBinary({ PATH: ['.', '', process.env.PATH ?? process.env.Path ?? ''].join(path.delimiter) }, r)
    expect(path.isAbsolute(resolved)).toBe(true)
    expect(path.dirname(resolved)).not.toBe(r)
    expect(await repoRoot(r)).toBe(r.split(path.sep).join('/'))
  })

  it('keeps an added line whole when it contains a bare carriage return', async () => {
    fresh()
    put('cr.txt', 'harmless\rTOKEN=value-after-cr\n')
    g('add', '-A')
    g('commit', '-q', '-m', 'cr')
    const seen: FileAdditions[] = []
    await streamHistory(r, {}, (f) => seen.push(f))
    expect(seen.find((f) => f.file === 'cr.txt')?.lines).toEqual([{ line: 1, text: 'harmless\rTOKEN=value-after-cr' }])
  })

  it('still sees added lines of files marked binary or with a textconv driver in .gitattributes', async () => {
    fresh()
    put('.gitattributes', '*.env -diff\n*.cfg diff=hide\n')
    g('config', 'diff.hide.textconv', 'echo hidden')
    put('a.env', 'K=1\n')
    put('b.cfg', 'K=2\n')
    g('add', '-A')
    const added = await stagedAddedLines(r)
    expect(added.get('a.env')).toEqual(new Set([1]))
    expect(added.get('b.cfg')).toEqual(new Set([1]))
  })

  it('maps staged lines correctly whatever diff prefix settings the repository has', async () => {
    fresh()
    g('config', 'diff.mnemonicPrefix', 'true')
    g('config', 'diff.noprefix', 'true')
    put('b/inner.txt', 'x\n')
    g('add', '-A')
    expect(await stagedAddedLines(r)).toEqual(new Map([['b/inner.txt', new Set([1])]]))
  })

  it('lists type-changed staged files', async () => {
    fresh()
    if (process.platform === 'win32') return // symlink creation needs elevated rights on Windows
    fs.symlinkSync('base.txt', path.join(r, 'link'))
    g('add', '-A')
    g('commit', '-q', '-m', 'link')
    fs.rmSync(path.join(r, 'link'))
    put('link', 'now a file\n')
    g('add', '-A')
    expect(await stagedFiles(r)).toContain('link')
  })

  it('sees lines introduced while resolving a merge', async () => {
    fresh()
    g('checkout', '-q', '-b', 'side')
    put('base.txt', 'side\n')
    g('commit', '-q', '-am', 'side')
    g('checkout', '-q', 'main')
    put('base.txt', 'main\n')
    g('commit', '-q', '-am', 'main')
    try {
      g('merge', '-q', 'side')
    } catch {
      // expected conflict
    }
    put('base.txt', 'RESOLVED_WITH_NEW_LINE\n')
    g('commit', '-q', '-am', 'merge')
    const seen: FileAdditions[] = []
    await streamHistory(r, {}, (f) => seen.push(f))
    const texts = seen.flatMap((f) => f.lines.map((l) => l.text))
    expect(texts).toContain('RESOLVED_WITH_NEW_LINE')
  }, 30_000)

  it('never runs commands from repository config (fsmonitor, signature programs)', async () => {
    fresh()
    const marker = path.join(r, 'pwned').split(path.sep).join('/')
    const script = path.join(r, 'hook.sh').split(path.sep).join('/')
    fs.writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 })
    put('x.txt', 'x\n')
    g('add', '-A') // before the hostile config: plain git would run it too
    g('config', 'core.fsmonitor', script)
    g('config', 'log.showSignature', 'true')
    g('config', 'gpg.program', script)
    await listFiles(r, [])
    await stagedAddedLines(r)
    await streamHistory(r, {}, () => undefined)
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('shows the root commit even when the repository hides it', async () => {
    fresh()
    g('config', 'log.showRoot', 'false')
    const seen: FileAdditions[] = []
    await streamHistory(r, {}, (f) => seen.push(f))
    expect(seen.map((f) => f.file)).toContain('base.txt')
  })

  it('reads the stage-0 blob even for a file whose name looks like a stage number', async () => {
    fresh()
    put('1:x.txt', 'real content\n')
    put('x.txt', 'decoy\n')
    g('add', '-A')
    if (process.platform === 'win32') return // ':' is not a valid file-name character on Windows
    expect((await stagedBlob(r, '1:x.txt')).toString('utf8')).toBe('real content\n')
  })

  it('treats paths as literal, never as pathspec magic', async () => {
    fresh()
    put('src/a.ts', 'a\n')
    expect(await listFiles(r, [':(exclude)src'])).toEqual([])
    expect(await listFiles(r, ['src'])).toEqual(['src/a.ts'])
    expect((await listFiles(r, [''])).sort()).toEqual(['base.txt', 'src/a.ts'])
  })

  it('ignores PATH entries anywhere inside the enclosing repository, including "..name" directories', () => {
    fresh()
    const sub = path.join(r, 'deep', 'er')
    fs.mkdirSync(sub, { recursive: true })
    const planted = path.join(r, '..evil')
    fs.mkdirSync(path.join(r, 'tools'), { recursive: true })
    fs.mkdirSync(planted, { recursive: true })
    for (const d of [path.join(r, 'tools'), planted]) {
      fs.writeFileSync(path.join(d, process.platform === 'win32' ? 'git.exe' : 'git'), '', { mode: 0o755 })
    }
    const env = { PATH: [path.join(r, 'tools'), planted, process.env.PATH ?? process.env.Path ?? ''].join(path.delimiter) }
    const resolved = gitBinary(env, sub)
    expect(resolved.startsWith(fs.realpathSync(r))).toBe(false)
  })

  it('never lets a submodule run its own diff configuration', async () => {
    fresh()
    const inner = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'sub-')))
    const run = (cwd: string, ...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...args], {
        cwd,
        encoding: 'utf8',
      })
    run(inner, 'init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(inner, 'f.txt'), 'one\n')
    run(inner, 'add', '-A')
    run(inner, 'commit', '-q', '-m', 'one')
    run(r, 'submodule', 'add', '-q', inner.split(path.sep).join('/'), 'sub')
    run(r, 'commit', '-q', '-m', 'add sub')
    const subDir = path.join(r, 'sub')
    fs.writeFileSync(path.join(subDir, 'f.txt'), 'two\n')
    run(subDir, 'commit', '-q', '-am', 'two')
    run(r, 'add', 'sub')
    const marker = path.join(r, 'pwned').split(path.sep).join('/')
    const script = path.join(r, 'ext.sh').split(path.sep).join('/')
    fs.writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 })
    run(r, 'config', 'diff.submodule', 'diff')
    run(subDir, 'config', 'diff.external', script)
    await stagedAddedLines(r)
    await streamHistory(r, {}, () => undefined)
    expect(fs.existsSync(marker)).toBe(false)
    fs.rmSync(inner, { recursive: true, force: true })
  }, 60_000)
})

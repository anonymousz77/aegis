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
  })
})

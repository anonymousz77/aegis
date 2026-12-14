import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chunkText, type Chunk, type SyntaxNode } from '../../src/core/search/chunk'
import { Indexer, SAVE_AFTER_MS, workspaceFiles } from '../../src/search/indexer'
import type { CodeParser } from '../../src/search/parser'
import { PoisonedTextError } from '../../src/search/pool'
import { withPreviews } from '../../src/search/previews'
import { SearchIndex } from '../../src/search/searchIndex'
import { FAKE_GITHUB_PAT } from '../helpers/fakeSecrets'

/** Which files may enter the index; no model or grammar needed. */
let root: string
/** This project's folder is a repository, so a folder without one has to be elsewhere. */
const outsideAnyRepository = (): void => {
  fs.rmSync(root, { recursive: true, force: true })
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-files-')))
}
const write = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), text)
}

beforeEach(() => {
  fs.mkdirSync(path.join(process.cwd(), '.vitest-tmp'), { recursive: true })
  root = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'files-')))
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

const plainParser = {
  chunk: async (_f: string, text: string): Promise<Chunk[]> => chunkText(text, null, null),
} as unknown as CodeParser

const setup = (): { index: SearchIndex; indexer: Indexer } => {
  const { index } = SearchIndex.open(path.join(root, '.index'), 'm', 2)
  const embed = async (texts: readonly string[]): Promise<Float32Array[]> => texts.map((): Float32Array => Float32Array.from([1, 0]))
  return { index, indexer: new Indexer({ root, index, parser: plainParser, embed, include: (f): boolean => !f.startsWith('.index/') }) }
}

describe('files that may be indexed', () => {
  it('keeps git-ignored files out of watcher updates too, and drops a file that becomes ignored', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root })
    write('.gitignore', 'private/\n')
    write('src/a.ts', 'const publicThing = compute()\n')
    write('private/notes.txt', 'customer names and passwords\n')
    const { index, indexer } = setup()
    await indexer.build()
    await indexer.update(['src/a.ts', 'private/notes.txt'])
    expect(index.filePaths().sort()).toEqual(['.gitignore', 'src/a.ts'])

    write('.gitignore', 'private/\nsrc/a.ts\n')
    write('src/a.ts', 'const changedThing = compute()\n')
    expect(await indexer.update(['src/a.ts'])).toMatchObject({ removed: 1 })
    expect(index.filePaths()).toEqual(['.gitignore'])
  }, 30_000)

  it('fails instead of indexing everything when git cannot read the repository', async () => {
    fs.writeFileSync(path.join(root, '.git'), 'garbage\n')
    write('ignored-but-unknown.txt', 'some content here\n')
    await expect(workspaceFiles(root)).rejects.toThrow()
    await expect(setup().indexer.build()).rejects.toThrow()
  }, 30_000)
})

describe('changes the file watcher reports', () => {
  it('follows a renamed and a deleted folder, for which only the folder itself is reported', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root })
    write('src/auth/login.ts', 'const signIn = startSession()\n')
    write('src/auth/deep/token.ts', 'const token = refreshToken()\n')
    write('src/authors.ts', 'const authors = listAuthors()\n')
    const { index, indexer } = setup()
    await indexer.build()
    fs.renameSync(path.join(root, 'src/auth'), path.join(root, 'src/login'))
    await indexer.update(['src/auth', 'src/login'])
    expect(index.filePaths().sort()).toEqual(['src/authors.ts', 'src/login/deep/token.ts', 'src/login/login.ts'])
    fs.rmSync(path.join(root, 'src/login'), { recursive: true })
    expect(await indexer.update(['src/login'])).toMatchObject({ removed: 2 })
    expect(index.filePaths()).toEqual(['src/authors.ts'])
  }, 30_000)

  it('takes more changed paths than fit on a command line', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root })
    write('src/a.ts', 'const first = compute()\n')
    const { index, indexer } = setup()
    await indexer.build()
    write('src/b.ts', 'const second = compute()\n')
    const gone = Array.from({ length: 3000 }, (_, i) => `src/generated/a-rather-long-directory-name/file-${i}.ts`)
    for (const f of gone.slice(0, 900)) write(f, 'const generated = compute()\n')
    fs.rmSync(path.join(root, 'src/a.ts'))
    expect(await indexer.update([...gone, 'src/a.ts', 'src/b.ts'])).toMatchObject({ files: 901, removed: 1 })
    expect(index.file('src/b.ts')).toBeDefined()
  }, 60_000)

  it('applies a changed .gitignore to files that are already indexed', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root })
    write('notes/private.txt', 'customer names and addresses\n')
    write('src/a.ts', 'const first = compute()\n')
    const { index, indexer } = setup()
    await indexer.build()
    write('.gitignore', 'notes/\n')
    await indexer.update(['.gitignore'])
    expect(index.filePaths().sort()).toEqual(['.gitignore', 'src/a.ts'])
  }, 30_000)

  it('does not write the index to disk for every saved file, but soon after', async () => {
    outsideAnyRepository()
    write('a.txt', 'first words of a small file\n')
    const { index, indexer } = setup()
    await indexer.build()
    expect(index.needsSave).toBe(false)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const save = vi.spyOn(index, 'save')
      for (let i = 0; i < 3; i++) {
        write('a.txt', `other words, version ${i} of them\n`)
        await indexer.update(['a.txt'])
      }
      expect(save).not.toHaveBeenCalled()
      expect(index.needsSave).toBe(true)
      await vi.advanceTimersByTimeAsync(SAVE_AFTER_MS)
      await indexer.idle()
      expect(save).toHaveBeenCalledOnce()
      expect(index.needsSave).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  }, 30_000)
})

describe('a folder that is not a repository', () => {
  beforeEach(outsideAnyRepository)

  it('asks git about every repository inside it', async () => {
    for (const repo of ['app', 'deep/down/lib']) {
      write(`${repo}/.gitignore`, 'private/\n')
      write(`${repo}/src/a.ts`, 'const first = compute()\n')
      write(`${repo}/private/customers.txt`, 'customer names and addresses\n')
      execFileSync('git', ['init', '-q'], { cwd: path.join(root, repo) })
    }
    write('loose.txt', 'a file of no repository\n')
    const expected = ['app/.gitignore', 'app/src/a.ts', 'deep/down/lib/.gitignore', 'deep/down/lib/src/a.ts', 'loose.txt']
    expect(await workspaceFiles(root)).toEqual(expected)
    expect(await workspaceFiles(root, ['app/private/customers.txt', 'app/src/a.ts', 'loose.txt'])).toEqual(['app/src/a.ts', 'loose.txt'])
    expect(await workspaceFiles(root, ['deep'])).toEqual(expected.slice(2, 4))
  }, 30_000)

  it('leaves out a repository inside it that git cannot read, and says so', async () => {
    write('broken/.git', 'garbage\n')
    write('broken/ignored-but-unknown.txt', 'some content here\n')
    write('fine.txt', 'some content here\n')
    const warnings: string[] = []
    expect(await workspaceFiles(root, [], (m) => warnings.push(m))).toEqual(['fine.txt'])
    expect(warnings.join()).toMatch(/broken/)
  }, 30_000)

  it('fails when the folder itself cannot be read', async () => {
    await expect(workspaceFiles(path.join(root, 'missing'))).rejects.toThrow()
  })
})

describe('symbol names', () => {
  it('are cut to a sane length, alone and nested', () => {
    const name = 'x'.repeat(50_000)
    const text = `class ${name} {}\n`
    const leaf = (type: string, from: number, to: number): SyntaxNode => ({
      type,
      startIndex: from,
      endIndex: to,
      startPosition: { row: 0 },
      endPosition: { row: 0, column: to },
      text: text.slice(from, to),
      namedChildren: [],
      childForFieldName: () => null,
    })
    const id = leaf('type_identifier', 6, 6 + name.length)
    const cls = { ...leaf('class_declaration', 0, text.length - 1), childForFieldName: (n: string): SyntaxNode | null => (n === 'name' ? id : null) }
    const [chunk] = chunkText(text, { ...leaf('program', 0, text.length), namedChildren: [cls] }, 'typescript')
    expect(chunk.symbol?.length).toBeLessThanOrEqual(200)
  })
})

describe('what reaches the index', () => {
  it('never includes a credential found in the source', async () => {
    write('src/a.ts', `export const token = "${FAKE_GITHUB_PAT}"\nexport const retries = computeRetries()\n`)
    execFileSync('git', ['init', '-q'], { cwd: root })
    const { index } = SearchIndex.open(path.join(root, '.index'), 'm', 2)
    const seen: string[] = []
    const embed = async (texts: readonly string[]): Promise<Float32Array[]> => {
      seen.push(...texts)
      return texts.map((): Float32Array => Float32Array.from([1, 0]))
    }
    await new Indexer({ root, index, parser: plainParser, embed, include: (f): boolean => !f.startsWith('.index/') }).build()
    expect(seen.join('\n')).toContain('computeRetries')
    expect(seen.join('\n')).not.toContain(FAKE_GITHUB_PAT.slice(4, 14))
    for (const f of fs.readdirSync(path.join(root, '.index'))) {
      expect(fs.readFileSync(path.join(root, '.index', f), 'latin1').toLowerCase()).not.toContain(FAKE_GITHUB_PAT.slice(4, 14).toLowerCase())
    }
  }, 30_000)

  it('stops at the chunk limit and says so', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root })
    for (let i = 0; i < 6; i++) write(`f${i}.txt`, `file number ${i} has some words in it\n`)
    const { index } = SearchIndex.open(path.join(root, '.index'), 'm', 2)
    const embed = async (texts: readonly string[]): Promise<Float32Array[]> => texts.map((): Float32Array => Float32Array.from([1, 0]))
    const indexer = new Indexer({ root, index, parser: plainParser, embed, include: (f): boolean => !f.startsWith('.index/'), maxChunks: 4 })
    expect(await indexer.build()).toMatchObject({ chunks: 4, skipped: 2, limited: true })
    await indexer.clear()
    expect(index.chunkCount).toBe(0)
  }, 30_000)
})

describe('a full index', () => {
  beforeEach(outsideAnyRepository)

  it('holds the files that were changed last', async () => {
    const days: Record<string, number> = { 'a.txt': 3, 'b.txt': 1, 'c.txt': 2, 'd.txt': 2 }
    for (const [f, day] of Object.entries(days)) {
      write(f, `the file ${f} has some words in it\n`)
      fs.utimesSync(path.join(root, f), day * 86_400, day * 86_400)
    }
    const { index } = SearchIndex.open(path.join(root, '.index'), 'm', 2)
    const embed = async (texts: readonly string[]): Promise<Float32Array[]> => texts.map((): Float32Array => Float32Array.from([1, 0]))
    const indexer = new Indexer({ root, index, parser: plainParser, embed, include: (f): boolean => !f.startsWith('.index/'), maxChunks: 2 })
    expect(await indexer.build()).toMatchObject({ files: 2, skipped: 2, limited: true })
    expect(index.filePaths()).toEqual(['a.txt', 'c.txt'])
  }, 30_000)

  it('keeps a file that is edited while the index is at its limit', async () => {
    for (let i = 0; i < 4; i++) write(`f${i}.txt`, `file number ${i} has some words in it\n`)
    const { index } = SearchIndex.open(path.join(root, '.index'), 'm', 2)
    const embed = async (texts: readonly string[]): Promise<Float32Array[]> => texts.map((): Float32Array => Float32Array.from([1, 0]))
    const indexer = new Indexer({ root, index, parser: plainParser, embed, include: (f): boolean => !f.startsWith('.index/'), maxChunks: 4 })
    await indexer.build()
    for (let i = 0; i < 4; i++) write(`f${i}.txt`, `file number ${i} has quite different words in it\n`)
    expect(await indexer.update(['f0.txt', 'f1.txt', 'f2.txt', 'f3.txt'])).toMatchObject({ files: 4, chunks: 4, updated: 4, limited: false })
  }, 30_000)

  it('answers questions while it drops the traces of removed files', async () => {
    const count = 1500
    const dim = 8
    const vector = (n: number): Float32Array => {
      const v = Float32Array.from({ length: dim }, (_, i) => Math.sin(n * (i + 1)))
      const length = Math.hypot(...v)
      return v.map((x) => x / length)
    }
    const { index } = SearchIndex.open(path.join(root, '.index'), 'm', dim)
    for (let i = 0; i < count; i++) {
      const chunk: Chunk = { startLine: 1, endLine: 1, symbol: null, kind: 'block', text: `word${i}` }
      index.setFile(`f${i}`, { hash: 'h', size: 1, mtimeMs: 1 }, [chunk], [`word${i}`], [vector(i)])
    }
    for (let i = 0; i < count / 2; i++) index.removeFile(`f${i}`)
    expect(index.wantsCompaction).toBe(true)
    let pauses = 0
    await index.compact(async () => {
      pauses++
      expect(index.search('', vector(count - 1), 1, 'vector')[0].file).toBe(`f${count - 1}`)
    }, 1)
    expect(pauses).toBeGreaterThan(2)
    expect(index.wantsCompaction).toBe(false)
    for (const i of [count / 2, count - 1]) expect(index.search('', vector(i), 1, 'vector')[0].file).toBe(`f${i}`)
    index.save()
    expect(SearchIndex.open(path.join(root, '.index'), 'm', dim).index.chunkCount).toBe(count / 2)
  }, 60_000)

  it('is empty at once when it is cleared', async () => {
    write('a.txt', 'first words of a small file\n')
    const { index, indexer } = setup()
    await indexer.build()
    await indexer.clear()
    expect([index.fileCount, index.chunkCount, index.wantsCompaction]).toEqual([0, 0, false])
    expect(index.search('words', Float32Array.from([1, 0]), 5)).toEqual([])
    expect(await indexer.build()).toMatchObject({ files: 1, updated: 1 })
  }, 30_000)
})

describe('a file that brings the workers down', () => {
  it('is left out and named, and the others are indexed', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root })
    for (const name of ['a', 'bad', 'c']) write(`${name}.txt`, `the ${name} file has enough words to be indexed\n`)
    const { index } = SearchIndex.open(path.join(root, '.index'), 'm', 2)
    const embed = async (texts: readonly string[]): Promise<Float32Array[]> => {
      if (texts.some((t) => t.includes('bad'))) throw new PoisonedTextError('embedding failed twice: exit code 1')
      return texts.map((): Float32Array => Float32Array.from([1, 0]))
    }
    const warnings: string[] = []
    const include = (f: string): boolean => !f.startsWith('.index/')
    const indexer = new Indexer({ root, index, parser: plainParser, embed, include, onWarning: (m): void => void warnings.push(m) })
    expect(await indexer.build()).toMatchObject({ chunks: 2, updated: 2, skipped: 1 })
    expect(await indexer.build()).toMatchObject({ chunks: 2, updated: 0, skipped: 0 }) // not tried again
    expect(warnings.filter((w) => w.includes('bad.txt'))).toHaveLength(1)
  })

  it('blames no file when the runtime is broken: all are tried again later', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root })
    for (const name of ['a', 'b']) write(`${name}.txt`, `the ${name} file has enough words to be indexed\n`)
    const { index } = SearchIndex.open(path.join(root, '.index'), 'm', 2)
    let broken = true
    const embed = async (texts: readonly string[]): Promise<Float32Array[]> => {
      if (broken) throw new PoisonedTextError('embedding failed twice: exit code 1')
      return texts.map((): Float32Array => Float32Array.from([1, 0]))
    }
    const include = (f: string): boolean => !f.startsWith('.index/')
    const indexer = new Indexer({ root, index, parser: plainParser, embed, include })
    await expect(indexer.build()).rejects.toThrow('embedding failed')
    broken = false
    expect(await indexer.build()).toMatchObject({ chunks: 2, updated: 2 })
  })

  it('goes on when the index cannot be saved half-way', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root })
    for (const name of ['a', 'b']) write(`${name}.txt`, `the ${name} file has enough words to be indexed\n`)
    const { index } = SearchIndex.open(path.join(root, '.index'), 'm', 2)
    const save = index.save.bind(index)
    let calls = 0
    index.save = (): void => {
      if (++calls === 1) throw new Error('EPERM: locked')
      save()
    }
    const warnings: string[] = []
    const embed = async (texts: readonly string[]): Promise<Float32Array[]> => texts.map((): Float32Array => Float32Array.from([1, 0]))
    const include = (f: string): boolean => !f.startsWith('.index/')
    const indexer = new Indexer({ root, index, parser: plainParser, embed, include, saveStepMs: 0, onWarning: (m): void => void warnings.push(m) })
    expect(await indexer.build()).toMatchObject({ updated: 2 })
    expect(warnings.join()).toContain('EPERM')
    expect(index.needsSave).toBe(false)
  })
})

describe('an index at its limit', () => {
  it('gives up the oldest files for the one that was just changed', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root })
    for (let i = 0; i < 6; i++) {
      write(`f${i}.txt`, `item ${i} of a list with enough words to be indexed\n`)
      fs.utimesSync(path.join(root, `f${i}.txt`), 1000 + i, 1000 + i)
    }
    const { index } = SearchIndex.open(path.join(root, '.index'), 'm', 2)
    const embed = async (texts: readonly string[]): Promise<Float32Array[]> => texts.map((): Float32Array => Float32Array.from([1, 0]))
    const include = (f: string): boolean => !f.startsWith('.index/')
    const options = { root, index, parser: plainParser, embed, include }
    await new Indexer(options).build()
    expect(index.chunkCount).toBe(6)
    // The limit is lower now, and the oldest file is the one somebody works on.
    write('f0.txt', 'item zero was edited and still has enough words to be indexed\n')
    expect(await new Indexer({ ...options, maxChunks: 3 }).update(['f0.txt'])).toMatchObject({ updated: 1, limited: true })
    expect(index.filePaths().sort()).toEqual(['f0.txt', 'f4.txt', 'f5.txt'])
  }, 30_000)
})

describe('embedding and storing side by side', () => {
  /** 600 one-chunk files: two full rounds of 256 and a rest. Each vector encodes the number in its text. */
  const many = (maxChunks?: number): { index: SearchIndex; indexer: Indexer; storedAtRequest: number[] } => {
    execFileSync('git', ['init', '-q'], { cwd: root })
    for (let i = 0; i < 600; i++) write(`f${i}.txt`, `item ${i} of a list with enough words to be indexed\n`)
    const { index } = SearchIndex.open(path.join(root, '.index'), 'm', 2)
    const storedAtRequest: number[] = []
    const embed = async (texts: readonly string[]): Promise<Float32Array[]> => {
      storedAtRequest.push(index.chunkCount)
      return texts.map((t) => {
        const angle = Number(/item (\d+)/.exec(t)?.[1]) / 600
        return Float32Array.from([Math.cos(angle), Math.sin(angle)])
      })
    }
    const include = (f: string): boolean => !f.startsWith('.index/')
    return { index, storedAtRequest, indexer: new Indexer({ root, index, parser: plainParser, embed, include, maxChunks }) }
  }

  it('asks for the next round before the last one is stored, and gives every file its own vector', async () => {
    const { index, indexer, storedAtRequest } = many()
    expect(await indexer.build()).toMatchObject({ files: 600, chunks: 600, updated: 600, limited: false })
    expect([0, 255, 256, 511, 512, 599].map((i) => storedAtRequest[i])).toEqual([0, 0, 0, 0, 256, 256])
    for (const i of [0, 255, 256, 511, 512, 599]) {
      const v = Float32Array.from([Math.cos(i / 600), Math.sin(i / 600)])
      expect(index.search('', v, 1, 'vector')[0].file).toBe(`f${i}.txt`)
    }
  }, 60_000)

  it('saves a long first build in steps, so a crash does not cost all of it', async () => {
    const { index, indexer } = many()
    vi.useFakeTimers({ toFake: ['performance'] })
    try {
      const saved: number[] = []
      const save = index.save.bind(index)
      vi.spyOn(index, 'save').mockImplementation(() => {
        saved.push(index.chunkCount)
        save()
      })
      const setFile = index.setFile.bind(index)
      vi.spyOn(index, 'setFile').mockImplementation((...args) => {
        vi.advanceTimersByTime(1000) // each file takes a second
        setFile(...args)
      })
      await indexer.build()
      expect(saved).toEqual([256, 512, 600])
      expect(SearchIndex.open(path.join(root, '.index'), 'm', 2).index.chunkCount).toBe(600)
    } finally {
      vi.useRealTimers()
    }
  }, 60_000)

  it('keeps the finished files when the build is cancelled', async () => {
    const { index, indexer } = many()
    const ac = new AbortController()
    expect((await indexer.build((p) => p.done >= 300 && ac.abort(), ac.signal)).files).toBe(256)
    expect(index.chunkCount).toBe(256)
    expect((await indexer.build()).files).toBe(600)
  }, 60_000)

  it('counts chunks that are still being embedded towards the limit', async () => {
    const { indexer } = many(300)
    expect(await indexer.build()).toMatchObject({ chunks: 300, skipped: 300, limited: true })
  }, 60_000)
})

describe('withPreviews', () => {
  it('shows current file content and drops hits whose file is gone or outside the folder', () => {
    write('a.ts', 'function alpha() {\n  return retryRequest()\n}\n')
    const hit = { startLine: 1, endLine: 3, symbol: null, kind: 'function' as const, score: 1 }
    const out = withPreviews(root, [{ ...hit, file: 'a.ts' }, { ...hit, file: 'gone.ts' }, { ...hit, file: '../../package.json' }], ['retry'])
    expect(out).toHaveLength(1)
    expect(out[0].preview.lines[1].text).toBe('  return retryRequest()')
  })
})

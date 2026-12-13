import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chunkText, type Chunk, type SyntaxNode } from '../../src/core/search/chunk'
import { Indexer, workspaceFiles } from '../../src/search/indexer'
import type { CodeParser } from '../../src/search/parser'
import { withPreviews } from '../../src/search/previews'
import { SearchIndex } from '../../src/search/searchIndex'
import { FAKE_GITHUB_PAT } from '../helpers/fakeSecrets'

/** Which files may enter the index; no model or grammar needed. */
let root: string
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

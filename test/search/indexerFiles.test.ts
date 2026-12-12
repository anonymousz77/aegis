import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chunkText, type SyntaxNode } from '../../src/core/search/chunk'
import { Indexer, workspaceFiles } from '../../src/search/indexer'
import type { CodeParser } from '../../src/search/parser'
import { SearchIndex } from '../../src/search/searchIndex'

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

const setup = (): { index: SearchIndex; indexer: Indexer } => {
  const { index } = SearchIndex.open(path.join(root, '.index'), 'm', 2)
  const parser = { chunk: async (_f: string, text: string) => chunkText(text, null, null) } as unknown as CodeParser
  const embed = async (texts: readonly string[]): Promise<Float32Array[]> => texts.map(() => Float32Array.from([1, 0]))
  return { index, indexer: new Indexer({ root, index, parser, embed, include: (f) => !f.startsWith('.index/') }) }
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

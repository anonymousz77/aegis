import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { chunkDocument, chunkText, GRAMMAR_NAMES, grammarFor, MAX_CHUNK_LINES, type Chunk } from '../../src/core/search/chunk'
import { codeTokens } from '../../src/core/search/tokens'
import { CodeParser } from '../../src/search/parser'

const WASM = path.join(process.cwd(), 'node_modules', '@vscode', 'tree-sitter-wasm', 'wasm')
let parser: CodeParser
const errors: string[] = []

beforeAll(async () => {
  parser = await CodeParser.create(WASM, (m) => errors.push(m))
})
afterAll(() => parser.dispose())

const symbols = (chunks: Chunk[]): string[] => chunks.filter((c) => c.symbol !== null).map((c) => `${c.kind}:${c.symbol}`)

describe('code chunks', () => {
  const samples: Array<[string, string, string[]]> = [
    [
      'a.ts',
      `import x from 'y'\n\n/** Adds. */\nexport function add(a: number, b: number) {\n  return a + b\n}\n\nexport const retry = async (n: number) => {\n  return n\n}\n\ninterface Shape { area(): number }\n`,
      ['function:add', 'function:retry', 'type:Shape'],
    ],
    ['a.tsx', `export default function App() {\n  return <div>hello world</div>\n}\n`, ['function:App']],
    ['a.js', `function* ids() { yield 1 }\nclass Box { open() { return 1 } }\n`, ['function:ids', 'type:Box']],
    ['a.py', `import os\n\n@cache\ndef load(path):\n    """Reads it."""\n    return open(path)\n\nclass Repo:\n    def find(self, id):\n        return id\n`, ['function:load', 'type:Repo']],
    ['a.go', `package main\n\n// Run starts.\nfunc Run(n int) int { return n }\n\nfunc (s *Server) Stop() {}\n\ntype Server struct { port int }\n`, ['function:Run', 'function:Stop', 'type:Server']],
    ['A.java', `class A {\n  int f(int x) { return x; }\n}\n`, ['type:A']],
    ['a.rs', `fn main() { println!("hi"); }\nstruct P { x: i32 }\nimpl P { fn new() -> P { P { x: 1 } } }\n`, ['function:main', 'type:P', 'type:P']],
    ['a.cs', `namespace N { class C { void M() { } } }\n`, ['type:C']],
    ['a.cpp', `namespace n { int add(int a, int b) { return a + b; } }\nvoid Widget::draw() const { paint(); }\n`, ['function:add', 'function:Widget::draw']],
    ['a.rb', `module M\n  def self.go(x)\n    x\n  end\nend\n`, ['type:M']],
    ['a.php', `<?php\nfunction greet($n) { return "hi $n"; }\nclass K { function m() {} }\n`, ['function:greet', 'type:K']],
    ['a.sh', `#!/bin/bash\ndeploy() {\n  echo deploying now\n}\n`, ['function:deploy']],
  ]

  it.each(samples)('finds the definitions of %s', async (file, text, expected) => {
    expect(symbols(await parser.chunk(file, text))).toEqual(expected)
    expect(errors).toEqual([])
  })

  it('covers every grammar it declares', () => {
    expect(new Set(samples.map(([f]) => grammarFor(f)))).toEqual(new Set(GRAMMAR_NAMES))
  })

  it('keeps the doc comment and decorators with their function', async () => {
    const text = `const a = 1\n\n/**\n * Waits, then tries again.\n */\nexport async function backoff() {\n  return 1\n}\n`
    const c = (await parser.chunk('a.ts', text)).find((x) => x.symbol === 'backoff')
    expect(c).toMatchObject({ startLine: 3, endLine: 8, kind: 'function' })
    const py = (await parser.chunk('a.py', `x = 1\n\n# note\n@app.get("/")\ndef home():\n    return 1\n`)).find((x) => x.symbol === 'home')
    expect(py).toMatchObject({ startLine: 3, endLine: 6 })
  })

  it('splits a large class into its methods plus the remaining header and fields', async () => {
    const methods = Array.from({ length: 12 }, (_, i) => `  method${i}(value: number) {\n    const doubled = value * ${i}\n    return doubled\n  }\n`)
    const text = `class Big {\n  private counter = 0\n  readonly name = 'big'\n\n${methods.join('\n')}}\n`
    const chunks = await parser.chunk('big.ts', text)
    expect(symbols(chunks)).toEqual(['type:Big', ...methods.map((_, i) => `function:Big.method${i}`)])
    expect(chunks[0].text).toContain("readonly name = 'big'")
  })

  it('splits long functions and plain text into overlapping windows', async () => {
    const body = Array.from({ length: 150 }, (_, i) => `  step(${i})`).join('\n')
    const chunks = await parser.chunk('long.ts', `function long() {\n${body}\n}\n`)
    expect(chunks.length).toBe(3)
    expect(chunks.every((c) => c.symbol === 'long' && c.endLine - c.startLine < MAX_CHUNK_LINES)).toBe(true)
    expect(chunks[1].startLine).toBe(chunks[0].endLine - 9)
    const md = await parser.chunk('README.md', Array.from({ length: 100 }, (_, i) => `line number ${i}`).join('\n'))
    expect(md.map((c) => [c.startLine, c.endLine, c.kind])).toEqual([
      [1, 60, 'block'],
      [51, 100, 'block'],
    ])
  })

  it('indexes every line of a text with long lines', async () => {
    const paragraphs = Array.from({ length: 90 }, (_, i) => `Paragraph ${i}: ${'many words of prose '.repeat(20)}end${i}.`)
    const chunks = await parser.chunk('guide.md', paragraphs.join('\n'))
    const text = chunks.map((c) => c.text).join('\n')
    for (const p of paragraphs) expect(text).toContain(p)
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(6000)
      expect(c.text).toBe(paragraphs.slice(c.startLine - 1, c.endLine).join('\n'))
    }
  })

  it('still indexes files with syntax errors', async () => {
    const chunks = await parser.chunk('broken.ts', 'function ok() { return 1 }\n\nfunction broken( { {{{\n const leftover = computeSomething()\n')
    expect(symbols(chunks)).toContain('function:ok')
    expect(chunks.map((c) => c.text).join('\n')).toContain('computeSomething')
  })

  it('property: every line with code ends up in some chunk, in bounds and in order', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom('function f() {', '}', '  const longEnoughName = compute()', '', '// words in a comment', 'class A {', '  m() { return 1 }'), { maxLength: 90 }),
        async (parts) => {
          const text = parts.join('\n')
          const chunks = await parser.chunk('p.ts', text)
          const lines = text.split('\n')
          const seen = new Set<number>()
          for (const c of chunks) {
            expect(c.startLine).toBeGreaterThanOrEqual(1)
            expect(c.endLine).toBeLessThanOrEqual(lines.length)
            expect(c.text).toBe(lines.slice(c.startLine - 1, c.endLine).join('\n'))
            for (let l = c.startLine; l <= c.endLine; l++) seen.add(l)
          }
          lines.forEach((l, i) => {
            if (l.includes('longEnoughName')) expect(seen.has(i + 1)).toBe(true)
          })
        }
      ),
      { numRuns: 100 }
    )
  })

  it('bounds what a hostile or generated file can produce', async () => {
    const oneLine = Array.from({ length: 5000 }, (_, i) => `function f${i}(){return ${i}}`).join(';')
    const chunks = await parser.chunk('min.js', oneLine)
    expect(chunks).toHaveLength(1)
    expect(chunks[0].text.length).toBeLessThanOrEqual(6000)
    const nested = `${'['.repeat(20_000)}1${']'.repeat(20_000)}\nconst after = reallyImportant()\n`
    const deep = await parser.chunk('deep.js', `const x = ${nested}`)
    expect(deep.map((c) => c.text).join('\n')).toContain('reallyImportant')
    const many = await parser.chunk('many.py', 'def f():\n    return 1\n'.repeat(5000))
    expect(many.length).toBeLessThanOrEqual(2000)
  }, 30_000)

  it('tokenizes very long words in linear time', () => {
    const started = performance.now()
    expect(codeTokens('A'.repeat(500_000)).length).toBeLessThan(5)
    expect(performance.now() - started).toBeLessThan(500)
  })

  it('puts path and symbol into the indexed document', () => {
    expect(chunkDocument('src/a.ts', { symbol: 'f', text: 'code' })).toBe('src/a.ts f\ncode')
    expect(chunkText('', null, null)).toEqual([])
  })
})

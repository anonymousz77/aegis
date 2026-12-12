import { describe, expect, it } from 'vitest'
import { DiffParser, addedLinesByFile, unquoteGitPath, type FileAdditions } from '../../src/cli/gitdiff'

const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)

function parseAll(text: string): FileAdditions[] {
  const out: FileAdditions[] = []
  const p = new DiffParser((f) => out.push(f))
  for (const line of text.split('\n')) p.push(line)
  p.end()
  return out
}

describe('unquoteGitPath', () => {
  it('returns plain paths unchanged and decodes C-quoted ones (UTF-8 octal escapes)', () => {
    expect(unquoteGitPath('src/app.ts')).toBe('src/app.ts')
    expect(unquoteGitPath('"src/caf\\303\\251.ts"')).toBe('src/café.ts')
    expect(unquoteGitPath('"a\\"b\\\\c\\td"')).toBe('a"b\\c\td')
  })
})

describe('DiffParser', () => {
  it('collects added lines with their new-file line numbers per commit and file', () => {
    const log = [
      `\u0000commit ${COMMIT_A}`,
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -3,0 +4,2 @@ function x() {',
      '+const one = 1',
      '+const two = 2',
      '@@ -10 +12 @@',
      '-old',
      '+new',
      'diff --git a/gone.txt b/gone.txt',
      'deleted file mode 100644',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
      `\u0000commit ${COMMIT_B}`,
      'diff --git a/img.png b/img.png',
      'Binary files a/img.png and b/img.png differ',
      'diff --git "a/caf\\303\\251.env" "b/caf\\303\\251.env"',
      'new file mode 100644',
      '--- /dev/null',
      '+++ "b/caf\\303\\251.env"',
      '@@ -0,0 +1 @@',
      '+TOKEN=abc',
      '\\ No newline at end of file',
    ].join('\n')
    expect(parseAll(log)).toEqual([
      {
        commit: COMMIT_A,
        file: 'src/a.ts',
        lines: [
          { line: 4, text: 'const one = 1' },
          { line: 5, text: 'const two = 2' },
          { line: 12, text: 'new' },
        ],
      },
      { commit: COMMIT_B, file: 'café.env', lines: [{ line: 1, text: 'TOKEN=abc' }] },
    ])
  })

  it('treats "+++" inside hunk content as an added line, not a header', () => {
    const diff = ['diff --git a/x.md b/x.md', '--- a/x.md', '+++ b/x.md', '@@ -0,0 +1,2 @@', '+++ not a header', '+--- nor this'].join(
      '\n'
    )
    expect(parseAll(diff)[0].lines).toEqual([
      { line: 1, text: '++ not a header' },
      { line: 2, text: '--- nor this' },
    ])
  })

  it('strips CR from CRLF content lines', () => {
    const diff = ['diff --git a/w.txt b/w.txt', '--- a/w.txt', '+++ b/w.txt', '@@ -0,0 +1 @@', '+key=v\r'].join('\n')
    expect(parseAll(diff)[0].lines[0].text).toBe('key=v')
  })
})

describe('addedLinesByFile', () => {
  it('maps each file of a staged diff to its added line numbers', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,0 +2,3 @@',
      '+x',
      '+y',
      '+z',
      'diff --git a/b.ts b/b.ts',
      '--- a/b.ts',
      '+++ b/b.ts',
      '@@ -5 +5 @@',
      '-p',
      '+q',
    ].join('\n')
    expect(addedLinesByFile(diff)).toEqual(
      new Map([
        ['a.ts', new Set([2, 3, 4])],
        ['b.ts', new Set([5])],
      ])
    )
  })

  it('lists files whose staged change only removes lines, with no added lines', () => {
    const diff = ['diff --git a/c.ts b/c.ts', '--- a/c.ts', '+++ b/c.ts', '@@ -3 +2,0 @@', '-gone'].join('\n')
    expect(addedLinesByFile(diff)).toEqual(new Map([['c.ts', new Set()]]))
  })
})

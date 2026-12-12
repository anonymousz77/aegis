import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { ALLOW_MARKER, ALLOW_NEXT_LINE_MARKER, LineIndex, isInlineAllowed } from '../../src/core/suppress'

const KEY = ['sk', '_live_', 'Z'.repeat(24)].join('')

describe('isInlineAllowed', () => {
  it('honours an allow marker on the same line in any comment syntax', () => {
    for (const text of [
      `const k = "${KEY}" // ${ALLOW_MARKER}`,
      `k = "${KEY}"  # ${ALLOW_MARKER}: test fixture`,
      `<key>${KEY}</key> <!-- ${ALLOW_MARKER} -->`,
      `k = '${KEY}' -- ${ALLOW_MARKER}`,
    ]) {
      expect(isInlineAllowed(text, text.indexOf(KEY))).toBe(true)
    }
  })

  it('honours an allow-next-line marker on the line above only', () => {
    const text = `// ${ALLOW_NEXT_LINE_MARKER}\nconst k = "${KEY}"\nconst j = "${KEY}"\n`
    const first = text.indexOf(KEY)
    const second = text.indexOf(KEY, first + 1)
    expect(isInlineAllowed(text, first)).toBe(true)
    expect(isInlineAllowed(text, second)).toBe(false)
  })

  it('does not treat allow-next-line as a same-line allow', () => {
    const text = `const k = "${KEY}" // ${ALLOW_NEXT_LINE_MARKER}`
    expect(isInlineAllowed(text, text.indexOf(KEY))).toBe(false)
  })

  it('ignores markers on unrelated lines', () => {
    const text = `// ${ALLOW_MARKER}\n\nconst k = "${KEY}"`
    expect(isInlineAllowed(text, text.indexOf(KEY))).toBe(false)
  })

  it('handles CRLF line endings', () => {
    const text = `# ${ALLOW_NEXT_LINE_MARKER}\r\nTOKEN=${KEY}\r\n`
    expect(isInlineAllowed(text, text.indexOf(KEY))).toBe(true)
  })
})

describe('LineIndex', () => {
  it('maps offsets to 1-based line and column', () => {
    const idx = new LineIndex('ab\ncd\r\nef')
    expect(idx.position(0)).toEqual({ line: 1, column: 1 })
    expect(idx.position(1)).toEqual({ line: 1, column: 2 })
    expect(idx.position(3)).toEqual({ line: 2, column: 1 })
    expect(idx.position(7)).toEqual({ line: 3, column: 1 })
    expect(idx.lineText(2)).toBe('cd')
    expect(idx.lineCount).toBe(3)
  })

  it('agrees with a naive count for any text and offset', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), fc.nat(), (s, n) => {
        const text = s.replace(/x/g, '\n')
        const offset = text.length === 0 ? 0 : n % (text.length + 1)
        const before = text.slice(0, offset)
        const line = before.split('\n').length
        const column = offset - (before.lastIndexOf('\n') + 1) + 1
        expect(new LineIndex(text).position(offset)).toEqual({ line, column })
      })
    )
  })
})

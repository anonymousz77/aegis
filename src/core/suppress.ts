/**
 * Inline suppression markers and offset → line/column mapping.
 *
 * `aegis-allow` anywhere on a finding's line, or `aegis-allow-next-line` on the
 * line directly above it, suppresses the finding. Markers are matched as whole
 * words inside any comment syntax (`//`, `#`, `--`, `<!-- -->`, …), so the
 * same rule works for code, config and .env files.
 */

export const ALLOW_MARKER = 'aegis-allow'
export const ALLOW_NEXT_LINE_MARKER = 'aegis-allow-next-line'

const SAME_LINE = /(?<![\w-])aegis-allow(?![\w-])/
const NEXT_LINE = /(?<![\w-])aegis-allow-next-line(?![\w-])/

export interface Position {
  /** 1-based line number. */
  line: number
  /** 1-based column in UTF-16 code units (SARIF `utf16CodeUnits`). */
  column: number
}

/** Precomputed line starts so many offsets in one file map in O(log n) each. */
export class LineIndex {
  private readonly starts: number[] = [0]

  constructor(private readonly text: string) {
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) this.starts.push(i + 1)
  }

  get lineCount(): number {
    return this.starts.length
  }

  position(offset: number): Position {
    let lo = 0
    let hi = this.starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.starts[mid] <= offset) lo = mid
      else hi = mid - 1
    }
    return { line: lo + 1, column: offset - this.starts[lo] + 1 }
  }

  /** Text of a 1-based line without its line terminator. */
  lineText(line: number): string {
    const start = this.starts[line - 1]
    if (start === undefined) return ''
    const next = this.starts[line]
    const end = next === undefined ? this.text.length : next - 1
    const raw = this.text.slice(start, end)
    return raw.endsWith('\r') ? raw.slice(0, -1) : raw
  }
}

export function isInlineAllowed(text: string, offset: number, index: LineIndex = new LineIndex(text)): boolean {
  const { line } = index.position(offset)
  if (SAME_LINE.test(index.lineText(line))) return true
  return line > 1 && NEXT_LINE.test(index.lineText(line - 1))
}

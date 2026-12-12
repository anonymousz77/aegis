/**
 * Streaming parser for `git log -p --unified=0` / `git diff --unified=0`
 * output. Only added lines matter for secret scanning: a secret is introduced
 * by an addition, and its new-file line number is what we report.
 */

export interface AddedLine {
  /** 1-based line number in the new version of the file. */
  line: number
  text: string
}

export interface FileAdditions {
  commit?: string
  file: string
  lines: AddedLine[]
}

/** Prefix of the per-commit line produced by `--format=%x00commit %H`. */
export const COMMIT_MARKER = '\u0000commit '

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/

type State = 'none' | 'header' | 'hunk'

export class DiffParser {
  private commit: string | undefined
  private state: State = 'none'
  private file: string | null = null
  private lines: AddedLine[] = []
  private next = 0

  /** `emitEmpty`: also report files whose diff adds no lines (removals, mode changes). */
  constructor(
    private readonly emit: (f: FileAdditions) => void,
    private readonly opts: { emitEmpty?: boolean } = {}
  ) {}

  push(raw: string): void {
    if (raw.startsWith(COMMIT_MARKER)) {
      this.flush()
      this.commit = raw.slice(COMMIT_MARKER.length).trim()
      this.state = 'none'
      return
    }
    if (raw.startsWith('diff --git ')) {
      this.flush()
      this.state = 'header'
      return
    }
    if (this.state === 'header') {
      if (raw.startsWith('+++ ')) {
        const target = raw.slice(4).replace(/\t$/, '')
        this.file = target === '/dev/null' ? null : stripPrefix(unquoteGitPath(target))
      } else if (raw.startsWith('Binary files ')) {
        this.file = null
      } else if (raw.startsWith('@@ ')) {
        this.startHunk(raw)
      }
      return
    }
    if (this.state === 'hunk') {
      if (raw.startsWith('@@ ')) {
        this.startHunk(raw)
      } else if (raw.startsWith('+')) {
        if (this.file !== null) this.lines.push({ line: this.next, text: stripCr(raw.slice(1)) })
        this.next++
      } else if (raw.startsWith(' ')) {
        this.next++
      }
      // '-' removals and '\ No newline at end of file' do not advance the new-file counter.
    }
  }

  end(): void {
    this.flush()
  }

  private startHunk(raw: string): void {
    const m = HUNK.exec(raw)
    if (!m) return
    this.state = 'hunk'
    this.next = Number(m[1])
  }

  private flush(): void {
    if (this.file !== null && (this.lines.length > 0 || this.opts.emitEmpty)) {
      const out: FileAdditions = { file: this.file, lines: this.lines }
      if (this.commit !== undefined) out.commit = this.commit
      this.emit(out)
    }
    this.file = null
    this.lines = []
    this.state = 'none'
  }
}

/**
 * Added line numbers per file for a single (staged) diff. Every file the diff
 * describes is present, with an empty set when it only removes lines.
 */
export function addedLinesByFile(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>()
  const parser = new DiffParser(
    (f) => {
      const set = out.get(f.file) ?? new Set<number>()
      for (const l of f.lines) set.add(l.line)
      out.set(f.file, set)
    },
    { emitEmpty: true }
  )
  for (const line of diff.split('\n')) parser.push(line)
  parser.end()
  return out
}

/** Decodes git's C-style quoted paths (`"caf\303\251"` → `café`). */
export function unquoteGitPath(p: string): string {
  if (!(p.length >= 2 && p.startsWith('"') && p.endsWith('"'))) return p
  const body = p.slice(1, -1)
  const bytes: number[] = []
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 }
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch !== '\\') {
      for (const b of new TextEncoder().encode(ch)) bytes.push(b)
      continue
    }
    const nxt = body[i + 1]
    if (nxt !== undefined && /[0-7]/.test(nxt)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8))
      i += 3
    } else if (nxt !== undefined && nxt in simple) {
      bytes.push(simple[nxt])
      i += 1
    } else {
      bytes.push(92)
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

function stripPrefix(p: string): string {
  return p.startsWith('b/') ? p.slice(2) : p
}

function stripCr(s: string): string {
  return s.endsWith('\r') ? s.slice(0, -1) : s
}

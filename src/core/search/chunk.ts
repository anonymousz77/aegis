/**
 * Splits source files into searchable chunks (ADR-0007): one chunk per
 * function, method or small type, with its doc comment; classes contribute a
 * header chunk plus their members; everything else becomes overlapping line
 * windows. Works on any tree that looks like tree-sitter's, so the portable core
 * does not depend on the parser.
 */

export interface SyntaxNode {
  readonly type: string
  readonly startIndex: number
  readonly endIndex: number
  readonly startPosition: { row: number }
  readonly endPosition: { row: number; column: number }
  readonly text: string
  readonly namedChildren: ReadonlyArray<SyntaxNode | null>
  childForFieldName(name: string): SyntaxNode | null
}

export interface Chunk {
  /** 1-based, inclusive. */
  startLine: number
  endLine: number
  /** Qualified name (`UserRepo.findById`), or null for a plain block. */
  symbol: string | null
  kind: 'function' | 'type' | 'block'
  text: string
}

/** Longest chunk. The embedding model reads the first 128 tokens, about 500 characters of code; the keyword index reads all of it. */
export const MAX_CHUNK_LINES = 60
const OVERLAP_LINES = 10
/** A chunk also ends here, when its lines are long. */
export const MAX_CHUNK_CHARS = 6000
/** One endless line must not use up the whole chunk. */
const MAX_LINE_CHARS = 1000
/** Chunks per file; what is left of an extreme file is not indexed. */
export const MAX_CHUNKS_PER_FILE = 2000
const MAX_SYMBOL_CHARS = 200
/** Syntax trees deeper than this are generated or hostile; their content is indexed as line windows. */
const MAX_DEPTH = 200

interface Grammar {
  functions: ReadonlySet<string>
  /** Types that are indexed whole when small and by member when large. */
  types: ReadonlySet<string>
}

const g = (functions: string, types: string): Grammar => ({
  functions: new Set(functions.split(' ')),
  types: new Set(types.split(' ')),
})

const SCRIPT = g(
  'function_declaration generator_function_declaration method_definition',
  'class_declaration abstract_class_declaration interface_declaration type_alias_declaration enum_declaration internal_module'
)
const CPP = g('function_definition', 'class_specifier struct_specifier enum_specifier union_specifier')

/** Grammar name → node types. Grammar names are the `tree-sitter-<name>.wasm` files. */
const GRAMMARS: Readonly<Record<string, Grammar>> = {
  typescript: SCRIPT,
  tsx: SCRIPT,
  javascript: SCRIPT,
  python: g('function_definition', 'class_definition'),
  go: g('function_declaration method_declaration', 'type_declaration'),
  java: g(
    'method_declaration constructor_declaration compact_constructor_declaration',
    'class_declaration interface_declaration enum_declaration record_declaration annotation_type_declaration'
  ),
  rust: g('function_item macro_definition', 'impl_item struct_item enum_item trait_item union_item'),
  'c-sharp': g(
    'method_declaration constructor_declaration local_function_statement operator_declaration',
    'class_declaration interface_declaration struct_declaration record_declaration enum_declaration'
  ),
  cpp: CPP,
  ruby: g('method singleton_method', 'class module'),
  php: g('function_definition method_declaration', 'class_declaration interface_declaration trait_declaration enum_declaration'),
  bash: g('function_definition', ''),
}

const GRAMMAR_OF_EXT: Readonly<Record<string, string>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  py: 'python',
  pyi: 'python',
  go: 'go',
  java: 'java',
  rs: 'rust',
  cs: 'c-sharp',
  c: 'cpp',
  h: 'cpp',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hh: 'cpp',
  hpp: 'cpp',
  rb: 'ruby',
  rake: 'ruby',
  php: 'php',
  sh: 'bash',
  bash: 'bash',
}

export const GRAMMAR_NAMES: readonly string[] = Object.keys(GRAMMARS)

/** tree-sitter grammar for a file, or null when it is split into line windows. */
export function grammarFor(filePath: string): string | null {
  const ext = /\.([A-Za-z0-9]+)$/.exec(filePath)?.[1].toLowerCase()
  return (ext && GRAMMAR_OF_EXT[ext]) ?? null
}

/** Wrappers whose range (decorators, `export`, template head) belongs to the definition inside. */
const WRAPPERS = new Set(['export_statement', 'decorated_definition', 'template_declaration', 'ambient_declaration'])
const FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'function', 'generator_function'])
const COMMENTS = new Set(['comment', 'line_comment', 'block_comment'])

interface Definition {
  name: string | null
  isFunction: boolean
  /** Node whose children hold the members. */
  inner: SyntaxNode
}

/** First identifier of a C-style declarator (`*ns::Widget::draw(int)` → `ns::Widget::draw`). */
function declaratorName(node: SyntaxNode): string | null {
  let cur: SyntaxNode | null = node.childForFieldName('declarator')
  while (cur) {
    const next: SyntaxNode | null = cur.childForFieldName('declarator')
    if (!next) return cur.text.split('(')[0].replace(/^[*&\s]+/, '') || null
    cur = next
  }
  return null
}

function nameOf(node: SyntaxNode): string | null {
  const direct = node.childForFieldName('name')
  if (direct) return direct.text
  if (node.type === 'impl_item') return node.childForFieldName('type')?.text ?? null
  if (node.type === 'type_declaration') {
    return node.namedChildren.find((c) => c?.childForFieldName('name'))?.childForFieldName('name')?.text ?? null
  }
  return declaratorName(node)
}

function definitionOf(node: SyntaxNode, grammar: Grammar): Definition | null {
  if (grammar.functions.has(node.type)) return { name: nameOf(node), isFunction: true, inner: node }
  if (grammar.types.has(node.type)) return { name: nameOf(node), isFunction: false, inner: node }
  if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
    // const handler = async () => { … }
    const declarator = node.namedChildren.find((c) => c?.type === 'variable_declarator')
    const value = declarator?.childForFieldName('value')
    if (declarator && value && FUNCTION_VALUES.has(value.type)) {
      return { name: declarator.childForFieldName('name')?.text ?? null, isFunction: true, inner: node }
    }
  }
  if (WRAPPERS.has(node.type)) {
    for (const child of node.namedChildren) {
      const d = child && definitionOf(child, grammar)
      if (d) return d
    }
  }
  return null
}

const lastRow = (n: SyntaxNode): number =>
  // Some grammars end a node at column 0 of the following line.
  n.endPosition.column === 0 && n.endPosition.row > n.startPosition.row ? n.endPosition.row - 1 : n.endPosition.row

export function chunkText(text: string, root: SyntaxNode | null, grammarName: string | null): Chunk[] {
  const lines = text.split(/\r?\n/)
  const grammar = grammarName ? GRAMMARS[grammarName] : undefined
  const out: Chunk[] = []
  const covered = new Uint8Array(lines.length)
  const emitted = new Set<string>()

  const emit = (from: number, to: number, symbol: string | null, kind: Chunk['kind']): void => {
    covered.fill(1, from, to + 1)
    for (const [a, b] of windows(lines, from, to)) {
      // Several definitions on one line share its text: index it once.
      const key = `${a}:${b}`
      if (emitted.has(key) || emitted.size >= MAX_CHUNKS_PER_FILE) continue
      emitted.add(key)
      const body = joinLines(lines, a, b)
      if (body.trim() !== '') out.push({ startLine: a + 1, endLine: b + 1, symbol, kind, text: body })
    }
  }

  const visit = (node: SyntaxNode, scope: string | null, depth: number): void => {
    if (depth > MAX_DEPTH) return // its lines stay uncovered and become windows
    let commentStart = -1
    let commentEnd = -2
    for (const child of node.namedChildren) {
      if (!child) continue
      if (COMMENTS.has(child.type)) {
        // Comment lines directly above a definition belong to it.
        if (child.startPosition.row !== commentEnd + 1) commentStart = child.startPosition.row
        commentEnd = lastRow(child)
        continue
      }
      const def = grammar ? definitionOf(child, grammar) : null
      const first = commentEnd + 1 === child.startPosition.row && commentStart >= 0 ? commentStart : child.startPosition.row
      commentEnd = -2
      if (!def) {
        visit(child, scope, depth + 1)
        continue
      }
      const last = lastRow(child)
      const name = def.name?.slice(0, MAX_SYMBOL_CHARS) ?? null
      const symbol = name === null ? scope : scope === null ? name : `${scope}.${name}`.slice(0, MAX_SYMBOL_CHARS)
      if (def.isFunction || last - first < MAX_CHUNK_LINES / 2) {
        emit(first, last, symbol, def.isFunction ? 'function' : 'type')
        continue
      }
      // A large type: its members one by one, then what is left (header, fields) as one or more chunks.
      const before = out.length
      visit(def.inner, symbol, depth + 1)
      emitGaps(first, last, symbol, 'type', before)
    }
  }

  /** Emits every uncovered stretch between two rows that has some content. */
  const emitGaps = (from: number, to: number, symbol: string | null, kind: Chunk['kind'], insertAt = out.length): void => {
    const gaps: Array<[number, number]> = []
    let start = -1
    for (let r = from; r <= to + 1; r++) {
      const open = r <= to && covered[r] === 0
      if (open && start === -1) start = r
      if (!open && start !== -1) {
        gaps.push([start, r - 1])
        start = -1
      }
    }
    const members = out.splice(insertAt)
    for (const [a, b] of gaps) {
      if ((joinLines(lines, a, b).match(/[A-Za-z0-9_]/g) ?? []).length >= 12) emit(a, b, symbol, kind)
      else covered.fill(1, a, b + 1)
    }
    out.push(...members)
  }

  if (root && grammar) visit(root, null, 0)
  emitGaps(0, lines.length - 1, null, 'block')
  return out.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)
}

/** Text of a row range, at most MAX_CHUNK_CHARS long. */
function joinLines(lines: readonly string[], from: number, to: number): string {
  let body = lines[from].slice(0, MAX_LINE_CHARS)
  for (let r = from + 1; r <= to && body.length < MAX_CHUNK_CHARS; r++) body += `\n${lines[r].slice(0, MAX_LINE_CHARS)}`
  return body.slice(0, MAX_CHUNK_CHARS)
}

/**
 * Row ranges of at most MAX_CHUNK_LINES and MAX_CHUNK_CHARS that leave no row out.
 * They overlap, so nothing is cut without context, unless long lines ended the first one.
 */
function* windows(lines: readonly string[], from: number, to: number): Generator<[number, number]> {
  for (let a = from; ; ) {
    const last = Math.min(to, a + MAX_CHUNK_LINES - 1)
    let b = a
    let chars = Math.min(lines[a].length, MAX_LINE_CHARS)
    while (b < last) {
      chars += 1 + Math.min(lines[b + 1].length, MAX_LINE_CHARS)
      if (chars > MAX_CHUNK_CHARS) break
      b++
    }
    yield [a, b]
    if (b === to) return
    a = b === last ? b + 1 - OVERLAP_LINES : b + 1
  }
}

/** What the embedding model and the keyword index see: location and name first, then the code. */
export function chunkDocument(filePath: string, c: Pick<Chunk, 'symbol' | 'text'>): string {
  return `${filePath}${c.symbol ? ` ${c.symbol}` : ''}\n${c.text}`
}

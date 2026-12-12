/**
 * tree-sitter in WebAssembly (ADR-0007). The runtime and each grammar are read
 * from disk by this module and handed over as bytes, so the library never
 * fetches anything. Grammars load on first use; a grammar that fails to load or a
 * file that fails to parse falls back to line windows.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { chunkText, grammarFor, type Chunk, type SyntaxNode } from '../core/search/chunk'

type TreeSitter = typeof import('@vscode/tree-sitter-wasm')
type Language = import('@vscode/tree-sitter-wasm').Language
type Parser = import('@vscode/tree-sitter-wasm').Parser

/** Files above this size are split into line windows without parsing. */
const MAX_PARSE_CHARS = 1024 * 1024

export class CodeParser {
  private readonly grammars = new Map<string, Promise<Language | null>>()

  private constructor(
    private readonly lib: TreeSitter,
    private readonly parser: Parser,
    private readonly wasmDir: string,
    private readonly onError: (message: string) => void
  ) {}

  /** `wasmDir` holds tree-sitter.js, tree-sitter.wasm and the grammars. */
  static async create(wasmDir: string, onError: (message: string) => void = () => undefined): Promise<CodeParser> {
    // Loaded from disk next to its .wasm files, so it is never bundled.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const lib = require(path.join(wasmDir, 'tree-sitter.js')) as TreeSitter
    // Emscripten accepts the bytes directly; the typings only mention `locateFile`.
    const options = { wasmBinary: fs.readFileSync(path.join(wasmDir, 'tree-sitter.wasm')) }
    await lib.Parser.init(options as unknown as Parameters<typeof lib.Parser.init>[0])
    return new CodeParser(lib, new lib.Parser(), wasmDir, onError)
  }

  private grammar(name: string): Promise<Language | null> {
    let g = this.grammars.get(name)
    if (!g) {
      g = (async (): Promise<Language | null> => {
        try {
          return await this.lib.Language.load(fs.readFileSync(path.join(this.wasmDir, `tree-sitter-${name}.wasm`)))
        } catch (err) {
          this.onError(`grammar ${name} is unavailable: ${(err as Error).message}`)
          return null
        }
      })()
      this.grammars.set(name, g)
    }
    return g
  }

  async chunk(filePath: string, text: string): Promise<Chunk[]> {
    const name = grammarFor(filePath)
    const language = name && text.length <= MAX_PARSE_CHARS ? await this.grammar(name) : null
    if (!language) return chunkText(text, null, null)
    let tree: ReturnType<Parser['parse']> = null
    try {
      this.parser.setLanguage(language)
      tree = this.parser.parse(text)
      if (tree) return chunkText(text, tree.rootNode as SyntaxNode, name)
    } catch (err) {
      // A parser or WASM failure must not stop the indexing run.
      this.onError(`${filePath} was split without its syntax tree: ${(err as Error).message}`)
    } finally {
      tree?.delete()
    }
    return chunkText(text, null, null)
  }

  dispose(): void {
    this.parser.delete()
  }
}

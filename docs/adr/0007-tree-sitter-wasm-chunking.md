# ADR-0007: Chunk code with web-tree-sitter (WASM) grammars

*   Status: Accepted
*   Date: 2026-12-11

## Context

Search results should be whole functions/classes, not arbitrary line windows. We need parsers for
the major languages that run in the extension host on all five platforms.

## Decision

Use the tree-sitter WASM runtime and grammars from `@vscode/tree-sitter-wasm` (MIT, maintained by
the VS Code team; bundles the runtime and grammars for TypeScript, TSX, JavaScript, Python, Go,
Java, Rust, C#, C++, Ruby, PHP, Bash, CSS and more, built against one runtime ABI). Grammars are
loaded lazily per language, from bytes read by our own code, so the library never fetches anything.

`src/core/search/chunk.ts` walks the syntax tree with a small table of node types per language
instead of tree-sitter queries: names need the enclosing type (`UserRepo.findById`) and wrappers
(`export`, decorators, templates) belong to the definition inside, which queries express badly.

*   A function or method is one chunk, including its comment and decorators.
*   A type that fits into one chunk stays whole; a larger one becomes a header chunk plus one chunk per member.
*   Anything longer than 60 lines is split into overlapping windows (10 lines) that keep the name.
*   Code between definitions, files without a grammar and files that fail to parse become line windows.
*   Limits that keep hostile files cheap: 2,000 chunks per file, 6,000 characters per chunk and
    1,000 per line, 1 MB per file.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Fixed line windows | Trivial | Cuts functions in half; worse retrieval |
| VS Code `DocumentSymbolProvider` | Uses installed language servers | Requires opening every document; depends on which extensions the user has; slow for 10k files |
| Native `tree-sitter` Node bindings | Fastest parsing | Native addon per platform/Electron ABI |
| Individual `tree-sitter-<lang>` WASM files from different packages | Pick any grammar | ABI drift between grammar builds and runtime |
| **@vscode/tree-sitter-wasm (chosen)** | One ABI-consistent set, WASM, maintained | ~22 MB unpacked (we ship only the listed grammars); C uses the C++ grammar |

## Consequences

*   The runtime and 12 grammars are copied into `out/wasm/` at build time (20 MB, 2 MB zipped);
    VSIX size is checked in CI.
*   A test keeps the grammar list of the build equal to the one the chunker knows.

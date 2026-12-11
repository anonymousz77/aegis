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
loaded lazily per language. Chunk queries select function/method/class nodes; oversized nodes are
split at child boundaries; uncovered top-level code and unsupported languages fall back to
60-line windows with 10-line overlap.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Fixed line windows | Trivial | Cuts functions in half; worse retrieval |
| VS Code `DocumentSymbolProvider` | Uses installed language servers | Requires opening every document; depends on which extensions the user has; slow for 10k files |
| Native `tree-sitter` Node bindings | Fastest parsing | Native addon per platform/Electron ABI |
| Individual `tree-sitter-<lang>` WASM files from different packages | Pick any grammar | ABI drift between grammar builds and runtime |
| **@vscode/tree-sitter-wasm (chosen)** | One ABI-consistent set, WASM, maintained | ~22 MB unpacked (we ship only the listed grammars); C uses the C++ grammar |

## Consequences

*   Grammars are copied into `out/wasm/` at build time; VSIX size is checked in CI.

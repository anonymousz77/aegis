# ADR-0014: Single repository — extension at the root, CLI / site / ml as sub-projects

*   Status: Accepted
*   Date: 2026-12-11

## Context

Five deliverables share the detection core: VS Code extension, CLI (npm), GitHub Action, website
demo, and the Python ML pipeline (which calls the TS feature code). The repository URL is linked
from external places and must not change.

## Decision

*   Extension manifest stays at the repository root (`package.json`), sources in `src/` split into
    `core/` (portable), `extension/`, `webview/`, `net/`, `runtime/`, `search/`, `workers/`, `cli/`, `ml/` (Node
    feature CLI) and `tools/` (benchmarks).
*   `cli/package.json` is the published npm package; its `dist/` is produced by esbuild from
    `src/cli`, bundling `core` and onnxruntime-web, so it has zero runtime dependencies.
*   `site/` is an independent Astro project that imports `src/core` through a path alias.
*   `ml/` is a uv-managed Python project.
*   `action.yml` at the root makes the repo usable as `anonymousz77/aegis@v1.0.3`. There is no moving
    `v1` tag: pinning the action pins the scanner.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| npm workspaces (`packages/*`) | Clear package boundaries | `vsce` dependency detection and hoisting with workspaces is fragile; more moving parts |
| Separate repositories | Independent releases | Core duplicated or published separately; cross-repo PRs |
| **Root extension + sub-projects (chosen)** | One PR changes core and all consumers; lint rules enforce boundaries | Root `package.json` mixes extension manifest and dev scripts |

## Consequences

*   ESLint enforces two boundaries, the network and `src/core`; DESIGN.md lists them all.

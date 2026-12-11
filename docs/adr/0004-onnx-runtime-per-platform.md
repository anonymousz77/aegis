# ADR-0004: Native ONNX Runtime per platform, WASM fallback

*   Status: Accepted
*   Date: 2026-12-11

## Context

`onnxruntime-node` 1.31.1 ships native binaries for win32-x64, win32-arm64, linux-x64, linux-arm64
and darwin-arm64 — **not darwin-x64** (checked in the published tarball on 2026-12-11). The full
package is ~308 MB unpacked because it contains every platform plus DirectML DLLs on Windows. The
previous packaging (`vsce package --no-dependencies`) shipped **no** runtime at all, so the
inference worker could not load in an installed VSIX.

## Decision

*   Build one VSIX per target (`win32-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`,
    `linux-arm64`) from a staging directory that contains only that target's ORT binaries.
    DirectML/DXC DLLs are removed: Aegis uses the CPU execution provider only, and a spike confirmed
    the binding loads without them (win32-x64 runtime: 32 MB instead of ~211 MB).
*   `darwin-x64` ships onnxruntime-web's Node-compatible WASM build instead, behind the same
    `OrtBackend` interface. The same WASM path is the automatic fallback if the native binding fails
    to load on any platform.
*   The CLI and the browser demo always use the WASM build (no native install step, one artifact).

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Universal VSIX with all binaries | One artifact | ~300 MB; Marketplace limits; slow installs |
| WASM everywhere | One artifact, no native code | 2–4× slower embeddings; uses more CPU on large indexes |
| Download ORT at runtime | Small VSIX | Extra network egress; contradicts the privacy promise |
| **Chosen: per-target native + WASM fallback** | Small VSIX per platform; fastest path where available | Five build/test jobs; darwin-x64 slower |

## Consequences

*   Release CI must smoke-test each VSIX on a native runner of its platform.
*   Embedding throughput on darwin-x64 is reported separately in the benchmarks.

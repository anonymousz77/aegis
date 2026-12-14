# ADR-0008: Egress guard and SHA-256-pinned, resumable model downloads

*   Status: Accepted
*   Date: 2026-12-11

## Context

The promise "no code leaves your machine" must survive future changes and new dependencies. The
embedding model adds 16 MB to a VSIX that has 6 to 25 MB, depending on the platform. Secret detection
does not need it, so it is downloaded once, when the user first opens search.
The first download script trusted TLS plus a pinned commit, with no hash check, no resume, and non-atomic writes.

## Decision

*   `src/net/manifest.json`: for each file — URL pinned to a commit SHA, byte size, SHA-256.
*   `src/net/downloader.ts`: `.part` file, `Range` resume (accept only `206` with a matching
    `Content-Range`; a `200` restarts), streaming SHA-256, size check, `fsync`, atomic `rename`.
    Mismatch deletes the partial file and fails loudly. Concurrent callers share one in-flight
    download per file.
*   `src/net/guard.ts`: the only module allowed to open connections. Allows GET to manifest URLs and
    redirects to an explicit host allow-list; blocks everything else and counts attempts.
*   A folder works in place of the network: *Aegis: Install Search Model from Folder…* takes the same
    files from a disk and checks them the same way. Every GitHub release carries them.
*   Enforcement tests: static scan of the built bundles for network APIs outside the guard; runtime
    socket/DNS/TLS/fetch interception across all features; downloader tests against a local HTTPS
    server (resume, corrupt bytes, oversize, redirect to unlisted host, non-manifest URL).

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Ship the embedding model in the VSIX | No network at all | +16 MB for every user and every update, also for those who only want secret detection |
| Trust TLS + pinned revision (the first script) | Simple | CDN/repo compromise or truncated download goes unnoticed |
| Sigstore/cosign verification | Stronger provenance | Requires network to transparency logs; heavier |
| **Chosen: committed SHA-256 manifest + guard** | Integrity independent of transport; reviewable in PRs | Manifest must be updated with each model change (one PR) |

## Consequences

*   The stage-2 model is small and shipped inside the VSIX and the CLI. The build compiles its SHA-256
    into the code, and the loader refuses any other file.
*   The guard sees only JavaScript. Native libraries are checked separately: ONNX Runtime's builds report usage to
    Microsoft by default since they carry its telemetry library. `src/runtime/quietOrt.ts` switches that off before
    the library can load. CI traces its system calls in a machine without a network, with telemetry on as a
    control (it tries to connect) and the way Aegis loads it (it must not).

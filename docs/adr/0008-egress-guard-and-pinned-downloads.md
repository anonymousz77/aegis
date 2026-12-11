# ADR-0008: Egress guard and SHA-256-pinned, resumable model downloads

*   Status: Accepted
*   Date: 2026-12-11

## Context

The promise "no code leaves your machine" must survive future changes and new dependencies. The
embedding model (~23 MB) is too large to ship in every VSIX comfortably, so one download is needed.
The M1 script trusted TLS plus a pinned commit, with no hash check, no resume, and non-atomic writes.

## Decision

*   `src/net/manifest.json`: for each file — URL pinned to a commit SHA, byte size, SHA-256.
*   `src/net/downloader.ts`: `.part` file, `Range` resume (accept only `206` with a matching
    `Content-Range`; a `200` restarts), streaming SHA-256, size check, `fsync`, atomic `rename`.
    Mismatch deletes the partial file and fails loudly. Concurrent callers share one in-flight
    download per file.
*   `src/net/guard.ts`: the only module allowed to open connections. Allows GET to manifest URLs and
    redirects to an explicit host allow-list; blocks everything else and counts attempts.
*   Enforcement tests: static scan of the built bundles for network APIs outside the guard; runtime
    socket/DNS/TLS/fetch interception across all features; downloader tests against a local HTTPS
    server (resume, corrupt bytes, oversize, redirect to unlisted host, non-manifest URL).

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Ship the embedding model in the VSIX | No network at all | +23 MB × 5 VSIXes; every model update forces an extension update |
| Trust TLS + pinned revision (M1) | Simple | CDN/repo compromise or truncated download goes unnoticed |
| Sigstore/cosign verification | Stronger provenance | Requires network to transparency logs; heavier |
| **Chosen: committed SHA-256 manifest + guard** | Integrity independent of transport; reviewable in PRs | Manifest must be updated with each model change (one PR) |

## Consequences

*   The stage-2 model (≈0.5 MB) is shipped inside the VSIX and also listed in the manifest so its hash
    is verified at load time.

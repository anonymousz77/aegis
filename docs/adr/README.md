# Architecture Decision Records

Each record states the context, the decision, the alternatives that were weighed (with their
trade-offs) and the consequences we accept. A decision is not rewritten: a later one supersedes it with
a new record. Measurements and dated amendments are added to the record they belong to.

| ADR | Title | Status |
|-----|-------|--------|
| [0001](0001-two-stage-detection.md) | Two-stage secret detection; vendor rules are never suppressed by the model | Accepted |
| [0002](0002-single-source-features.md) | Stage-2 features implemented once, in TypeScript | Accepted |
| [0003](0003-stage2-model-family.md) | Gradient-boosted trees for stage-2; transformer only if it wins within budget | Accepted |
| [0004](0004-onnx-runtime-per-platform.md) | Native ONNX Runtime per platform, WASM fallback | Accepted |
| [0005](0005-ann-index-pure-ts-hnsw.md) | Pure-TypeScript HNSW instead of a native vector index | Accepted |
| [0006](0006-hybrid-retrieval-rrf.md) | Hybrid BM25 + vector retrieval fused with RRF | Accepted |
| [0007](0007-tree-sitter-wasm-chunking.md) | Chunk code with web-tree-sitter (WASM) grammars | Accepted |
| [0008](0008-egress-guard-and-pinned-downloads.md) | Egress guard and SHA-256-pinned, resumable model downloads | Accepted |
| [0009](0009-baseline-fingerprints.md) | Baseline and allowlist store salted HMAC fingerprints, never secrets | Accepted |
| [0010](0010-demo-csp-connect-none.md) | Website demo enforces `connect-src 'none'`, and no loads at all once it is ready | Accepted |
| [0011](0011-release-channels.md) | Platform-specific VSIX + Marketplace, Open VSX, GitHub Releases, npm | Accepted |
| [0012](0012-dataset-policy.md) | Synthetic secrets are generated at runtime and never committed | Accepted |
| [0013](0013-embedding-worker-pool.md) | Embeddings in a bounded worker-thread pool | Accepted |
| [0014](0014-repo-layout.md) | Single repository: extension at root, CLI/site/ml as sub-projects | Accepted |
| [0015](0015-site-accounts.md) | Optional accounts on the website keep counts only, on pages of their own | Accepted |

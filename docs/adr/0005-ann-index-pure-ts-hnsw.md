# ADR-0005: Pure-TypeScript HNSW instead of a native vector index

*   Status: Accepted
*   Date: 2026-12-11

## Context

Semantic search needs approximate nearest-neighbour (ANN) search over 384-dim normalised vectors.
Target scale: a large monorepo yields ~50k–200k chunks. Budgets: query p95 < 150 ms end-to-end,
index memory ≤ 500 MB at 100k chunks, activation < 200 ms, and every native dependency multiplies
the platform build/test matrix (ADR-0004).

## Decision

Implement HNSW (Malkov & Yashunin) in TypeScript (`src/core/search/hnsw.ts`): cosine via dot
product on normalised `Float32Array`s stored contiguously, M = 16, efConstruction = 120,
efSearch = 64 (configurable), deletions as tombstones with compaction in small steps when > 20% are deleted,
binary persistence (header + vectors + adjacency lists) written atomically. Correctness gate in CI:
recall@10 ≥ 0.95 against exact brute force on 20k random vectors.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Brute-force exact search | Trivial, exact | 51 ms per question at 100k chunks and 102 ms at 200k, against about 1 ms with the graph ([measured](../results/perf/search-xeon-8573c)). Within the budget at 100k chunks, but it leaves no room for slower computers |
| hnswlib-node | Mature, fast C++ | Native addon per platform + Electron ABI; no WASM build for the browser demo |
| usearch / faiss-node | Very fast, quantisation | Native per platform; faiss-node has no darwin-arm64 prebuilds for every Electron |
| sqlite-vec / LanceDB | Persistence + filtering | Native binaries; LanceDB adds ~100 MB; overkill for one workspace |
| **Pure-TS HNSW (chosen)** | Zero native deps; same code in extension, CLI, tests, browser; full control of persistence | We own correctness (mitigated by the recall gate and property tests); slower inserts than C++ |

## Consequences

*   Inserting took 2.3 ms per chunk at 100k chunks, more than half of what three workers need to embed
    one. efConstruction was lowered from 200, and a full node now drops a quarter of its links at once
    instead of one per insert; later runs measured 0.8 to 1.0 ms, on other processors
    (`docs/results/perf`).
    Inserting and embedding run side by side (ADR-0013). The retrieval evaluation records recall@10
    against exact search on real embeddings: 0.973 to 0.999 (`docs/results/search`).
*   If indexes exceed ~500k chunks, revisit with int8 quantisation or a native backend behind the same
    `VectorIndex` interface.
*   The default limit is 100k chunks. Both budgets hold there. At 200k the memory is 767 MB and the p95 of a
    question on random text 290 ms, nearly all of it BM25.

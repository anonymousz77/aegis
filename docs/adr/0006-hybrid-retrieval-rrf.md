# ADR-0006: Hybrid BM25 + vector retrieval fused with RRF

*   Status: Accepted
*   Date: 2026-12-11

## Context

Small sentence-embedding models capture intent ("retry with backoff") but miss exact identifiers
(`parseConfigV2`); BM25 is the reverse. Scores from the two are on incomparable scales.

## Decision

Retrieve top-50 from each, fuse with Reciprocal Rank Fusion: `score(d) = Σ 1 / (k + rank_i(d))`,
k = 60. Tokenisation for BM25 splits camelCase, PascalCase, snake_case and digits, lowercases, and
keeps the original identifier too. The evaluation reports BM25-only, vector-only and hybrid so the
benefit is measured, not assumed.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Vector only | Simplest | Weak on identifiers |
| Weighted score sum (α·cos + (1-α)·bm25) | Tunable | Needs score normalisation and α tuning per repo; brittle |
| Cross-encoder re-ranking | Best quality | Second model, ~10× latency per query on CPU |
| **RRF (chosen)** | Scale-free, no tuning, robust in published evaluations | Ignores score magnitudes |

## Consequences

*   One parameter (k) with a well-known default; the CodeSearchNet evaluation records its effect.

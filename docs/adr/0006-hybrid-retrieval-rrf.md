# ADR-0006: Hybrid BM25 + vector retrieval fused with RRF

*   Status: Accepted
*   Date: 2026-12-11

## Context

Small sentence-embedding models capture intent ("retry with backoff") but miss exact identifiers
(`parseConfigV2`); BM25 is the reverse. Scores from the two are on incomparable scales.

## Decision

Retrieve top-50 from each, fuse with weighted Reciprocal Rank Fusion:
`score(d) = Σ w_i / (k + rank_i(d))` with k = 5, weight 0.85 for the vector list and 1 for the
keyword list. A chunk found only by the vector index counts from a cosine similarity of 0.3, so that
a question with no answer in the code gets no results instead of the 20 least bad ones. Tokenisation for BM25 splits camelCase, PascalCase, snake_case and digits, lowercases, and
keeps the original identifier too. The evaluation reports BM25-only, vector-only and hybrid so the
benefit is measured, not assumed.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Vector only | Simplest | Weak on identifiers |
| Weighted score sum (α·cos + (1-α)·bm25) | Tunable | Needs score normalisation and α tuning per repo; brittle |
| Cross-encoder re-ranking | Best quality | Second model, ~10× latency per query on CPU |
| **RRF (chosen)** | Scale-free, two numbers to tune, robust in published evaluations | Ignores score magnitudes |

## Consequences

*   The usual default, k = 60 and equal weights, is made for merging many lists. With two lists it
    barely rewards a first place. On the validation part of CodeSearchNet (3,000 questions) the
    settings above give MRR@10 0.647 against 0.615 for the default. They were chosen there, from a
    grid of depths, k and weights; the test part was scored once afterwards
    ([results](../results/search/README.md)).
*   The similarity limit drops about 1% of the validation questions' best vector hits and most hits of
    off-topic questions (median best similarity 0.24).

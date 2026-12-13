# ADR-0013: Embeddings in a bounded worker-thread pool with padded batches

*   Status: Accepted
*   Date: 2026-12-11

## Context

Embedding is the dominant cost of indexing. Running it on the extension host thread would freeze
VS Code. M1 embedded one string at a time in a single worker.

## Decision

A pool of `min(4, cores − 1)` `worker_threads` (shared between the folders of a multi-root
workspace), each with its own tokenizer and ORT session (`intraOpNumThreads = 1`, so total
threads = pool size). Requests are padded batches of up to 32 chunks of similar length, truncated to
256 tokens. The pool restarts crashed workers (max 3 per 5 minutes), retries an in-flight batch once
and can be cancelled. A typed query goes ahead of everything that waits.

The pool, the parser and the index live in one **search worker** per workspace folder. The extension
host only exchanges small messages with it, so neither parsing, graph inserts nor saving an index can
make the editor stutter.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Single worker, ORT intra-op threads = N | Simpler | Tokenisation stays serial; ORT scaling on tiny models is poor |
| Child processes | Isolation from extension host crashes | Higher memory per process (~80 MB each), slower IPC |
| **Worker pool, 1 thread each (chosen)** | Near-linear scaling on small models; shared memory transfer of Float32Arrays | Must bound memory: each worker holds a model copy (~23 MB int8) |

## Consequences

*   Index throughput scales with cores up to the pool size; the benchmark records 1, 2 and 4 workers.

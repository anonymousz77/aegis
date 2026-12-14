# ADR-0013: Embeddings in a bounded worker-thread pool

*   Status: Accepted
*   Date: 2026-12-11

## Context

Embedding is the dominant cost of indexing. Running it on the extension host thread would freeze
VS Code. The first version embedded one string at a time in a single worker.

## Decision

A pool of `min(4, cores − 1)` `worker_threads` (shared between the folders of a multi-root
workspace), each with its own tokenizer and ORT session (`intraOpNumThreads = 1`, so total
threads = pool size). Workers get messages of up to 8 chunks and run the model once per chunk,
truncated to 128 tokens. While they embed one round of files, the indexing thread reads and chunks the
next one and stores the previous one. The pool restarts crashed workers (it gives up after more than 12 crashes without any result), retries an in-flight batch once
and can be cancelled. A typed query goes ahead of everything that waits.

The pool, the parser and the index live in one **search worker** per workspace folder. The extension
host only exchanges small messages with it, so neither parsing, graph inserts nor saving an index can
make the editor stutter.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Single worker, ORT intra-op threads = N | Simpler | Tokenisation stays serial; ORT scaling on tiny models is poor |
| Child processes | Isolation from extension host crashes | Higher memory per process (~80 MB each), slower IPC |
| Padded batches of 32 (used at first) | Fewer calls | No faster on one thread, because the padding is computed too (132 against 119 ms per chunk on the development laptop); the runtime keeps the memory of the largest batch, 590 MB per worker against 45 MB |
| **Worker pool, 1 thread each (chosen)** | Scales with physical cores (2 workers: 1.5 to 1.8 times one; 4 workers on 4 threads: 1.7 to 2.1 times); shared memory transfer of Float32Arrays | Must bound memory: each worker holds a model copy (~23 MB int8) |

## Consequences

*   Index throughput scales with cores up to the pool size; the benchmark records 1, 2 and 4 workers.
*   A worker that only waits for a WebAssembly compilation has an empty event loop, and older Node.js
    versions then block its thread for good (nodejs/node#47452). In VS Code 1.85 on a cold computer 5 of
    53 starts hung. `src/runtime/keepAlive.ts` holds a timer while the worker runs: 0 of 100 hung.

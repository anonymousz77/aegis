# Search quality

Questions and functions come from CodeSearchNet, pinned to one revision: the first paragraph of a
function's documentation is the question, the function without its documentation is the answer.
Per language, 500 questions are searched in an index of up to 10,000 functions, built by the code
that the extension runs. Every setting was chosen on the validation part.

## Validation part (3,000 questions in six languages)

| | MRR@10 | nDCG@10 | Found in the first 10 | Found first |
|---|---:|---:|---:|---:|
| Keyword search (BM25) | 0.604 | 0.648 | 78.8% | 50.9% |
| Search by meaning (vectors) | 0.518 | 0.563 | 70.3% | 42.2% |
| **Both, as shipped** | 0.647 | 0.693 | 83.4% | 54.5% |

| Language (MRR@10) | Chunks | Keyword | Meaning | Both | Graph against exact search, recall@10 |
|---|---:|---:|---:|---:|---:|
| Python | 10,818 | 0.572 | 0.585 | **0.654** | 0.988 |
| JavaScript | 7,572 | 0.432 | 0.341 | **0.466** | 0.985 |
| Go | 10,345 | 0.837 | 0.704 | **0.854** | 0.974 |
| Java | 10,867 | 0.635 | 0.428 | **0.651** | 0.973 |
| PHP | 11,931 | 0.535 | 0.424 | **0.572** | 0.984 |
| Ruby | 2,251 | 0.612 | 0.629 | **0.685** | 0.999 |

## What the numbers say

*   **Meaning alone is weaker than keywords here.** The questions are documentation sentences, which
    often repeat words of the function's name. The general-purpose model was not trained on code. It
    still adds to keyword search: the combination wins in every language.
*   **JavaScript is the weakest language** for both kinds of search.
*   **The model reads 128 tokens of a chunk.** Reading 256 takes longer and does not help: MRR@10 of
    vectors alone is 0.518 for both, and for functions of 25 lines or more it is worse
    (0.402 against 0.444).
*   Of 16 off-topic questions ("how long to boil an egg") asked in each language, more than half get no
    hit by meaning, because a hit needs a cosine similarity of 0.3. The limit was chosen here too.

## Speed and memory

Measured on GitHub's hosted runners with 4 threads, never on a laptop. The processor changes from run to
run, so two are listed.

| | AMD EPYC 9V45 | AMD EPYC 9V74 | Budget |
|---|---:|---:|---:|
| First index of 7,330 files (105,000 chunks) | 6 min 7 s | 8 min 36 s | |
| The same per 10,000 files | **8.4 min** | **11.7 min** | 5 min, **missed** |
| Opening the same repository again, nothing changed | 0.4 s | 0.4 s | |
| A typed question, model included, p95 | 18 ms | 14 ms | 150 ms, met |
| Both searches in 100,000 random chunks, p95 | 111 ms | 107 ms | 150 ms, met |
| Memory of an index of 100,000 chunks | 417 MB | 417 MB | 500 MB, met |
| Its size on disk | 259 MB | 259 MB | |

The whole process, with three copies of the model, takes about 1.3 GB while it builds that first index.
Files: [`search-epyc-9v45`](../perf/search-epyc-9v45) and [`search-epyc-9v74`](../perf/search-epyc-9v74).
[`search-xeon-6973p`](../perf/search-xeon-6973p) is from before inserts into the vector index were made cheaper
([ADR-0005](../../adr/0005-ann-index-pure-ts-hnsw.md)).

Files for the quality numbers: `validation-128.json` (shipped setting) and `validation-256.json`. The workflow
[`search-eval.yml`](../../../.github/workflows/search-eval.yml) repeats the measurement.

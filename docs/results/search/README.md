# Search quality

Questions and functions come from CodeSearchNet, pinned to one revision: the first paragraph of a
function's documentation is the question, the function without its documentation is the answer.
Per language, 500 questions are searched in an index of up to 10,000 functions, built by the code
that the extension runs. Every setting was chosen on the validation part;
the test part was searched once, with the shipped setting.

## Test part (3,000 questions in six languages, searched once)

| | MRR@10 | nDCG@10 | Found in the first 10 | Found first |
|---|---:|---:|---:|---:|
| Keyword search (BM25) | 0.606 | 0.653 | 79.9% | 50.6% |
| Search by meaning (vectors) | 0.520 | 0.565 | 70.5% | 42.8% |
| **Both, as shipped** | 0.653 | 0.701 | 84.8% | 54.7% |

| Language (MRR@10) | Chunks | Keyword | Meaning | Both | Graph against exact search, recall@10 |
|---|---:|---:|---:|---:|---:|
| Python | 10,534 | 0.574 | 0.608 | **0.689** | 0.990 |
| JavaScript | 6,112 | 0.480 | 0.384 | **0.507** | 0.983 |
| Go | 10,626 | 0.822 | 0.693 | **0.855** | 0.974 |
| Java | 11,606 | 0.616 | 0.436 | **0.626** | 0.979 |
| PHP | 11,659 | 0.543 | 0.414 | **0.581** | 0.984 |
| Ruby | 2,349 | 0.602 | 0.584 | **0.661** | 0.995 |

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
    hit by meaning, because a hit needs a cosine similarity of 0.3. The limit was chosen on the validation part too.

## Speed and memory

Measured on GitHub's hosted runners with 4 threads, never on a laptop. The processor changes from run to
run, so three are listed.

| | AMD EPYC 9V45 | AMD EPYC 9V74 | Intel Xeon 8573C | Budget |
|---|---:|---:|---:|---:|
| First index of 7,330 files (105,000 chunks) | 6 min 7 s | 8 min 36 s | 8 min 50 s | |
| The same per 10,000 files | **8.4 min** | **11.7 min** | **12.1 min** | 5 min, **missed** |
| Opening the same repository again, nothing changed | 0.4 s | 0.4 s | 0.3 s | |
| A typed question, model included, p95 | 18 ms | 14 ms | 20 ms | 150 ms, met |
| Both searches in 100,000 random chunks, p95 | 111 ms | 107 ms | 129 ms | 150 ms, met |
| Memory of an index of 100,000 chunks | 417 MB | 417 MB | 417 MB | 500 MB, met |
| Its size on disk | 259 MB | 259 MB | 259 MB | |

The whole process, with three copies of the model, takes about 1.3 GB while it builds that first index.
Files: [`search-epyc-9v45`](../perf/search-epyc-9v45), [`search-epyc-9v74`](../perf/search-epyc-9v74) and
[`search-xeon-8573c`](../perf/search-xeon-8573c).
[`search-xeon-6973p`](../perf/search-xeon-6973p) is from before inserts into the vector index were made cheaper
([ADR-0005](../../adr/0005-ann-index-pure-ts-hnsw.md)).

On the Xeon, larger indexes were measured as well. Beyond the default limit of 100,000 chunks the budgets no
longer hold:

| Random chunks | Both searches, p95 | Graph alone, p95 | Every vector compared, median | Memory |
|---:|---:|---:|---:|---:|
| 100,000 | 129 ms | 1.0 ms | 51 ms | 417 MB |
| 150,000 | 213 ms | 1.3 ms | 77 ms | 605 MB |
| 200,000 | 290 ms | 1.5 ms | 102 ms | 767 MB |

Files for the quality numbers: `test-128.json`, `validation-128.json` (shipped setting) and `validation-256.json`. The workflow
[`search-eval.yml`](../../../.github/workflows/search-eval.yml) repeats the measurement.

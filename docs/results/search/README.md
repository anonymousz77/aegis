# Search quality

Questions and functions come from CodeSearchNet, pinned to one revision: the first paragraph of a
function's documentation is the question, the function without its documentation is the answer.
Per language, 500 questions are searched in an index of up to 10,000 functions, built by the code
that the extension runs. Every setting was chosen on the validation part.

## Validation part (3,000 questions in six languages)

| | MRR@10 | nDCG@10 | Found in the first 10 | Found first |
|---|---:|---:|---:|---:|
| Keyword search (BM25) | 0.604 | 0.648 | 78.8% | 50.9% |
| Search by meaning (vectors) | 0.518 | 0.562 | 70.0% | 42.1% |
| **Both, as shipped** | 0.647 | 0.692 | 83.4% | 54.5% |

| Language (MRR@10) | Chunks | Keyword | Meaning | Both | Graph against exact search, recall@10 |
|---|---:|---:|---:|---:|---:|
| Python | 10,818 | 0.572 | 0.588 | **0.656** | 0.988 |
| JavaScript | 7,572 | 0.432 | 0.340 | **0.465** | 0.983 |
| Go | 10,344 | 0.837 | 0.698 | **0.852** | 0.962 |
| Java | 10,867 | 0.635 | 0.426 | **0.653** | 0.974 |
| PHP | 11,931 | 0.535 | 0.425 | **0.570** | 0.987 |
| Ruby | 2,251 | 0.612 | 0.630 | **0.685** | 0.999 |

## What the numbers say

*   **Meaning alone is weaker than keywords here.** The questions are documentation sentences, which
    often repeat words of the function's name. The general-purpose model was not trained on code. It
    still adds to keyword search: the combination wins in every language.
*   **JavaScript is the weakest language** for both kinds of search.
*   **The model reads 128 tokens of a chunk.** Reading 256 takes longer and does not help: MRR@10 of
    vectors alone is 0.519 against 0.518, and for functions of 25 lines or more it is worse
    (0.402 against 0.443).
*   Of 16 off-topic questions ("how long to boil an egg") asked in each language, more than half get no
    hit by meaning, because a hit needs a cosine similarity of 0.3. The limit was chosen here too.

## Speed and memory

Measured on GitHub's hosted runners with 4 threads, never on a laptop. The runner's processor changes
from run to run, so both are listed. The Xeon run is of the version before inserts into the vector
index were made cheaper.

| | AMD EPYC 9V74 (shipped code) | Intel Xeon 6973P-C | Budget |
|---|---:|---:|---:|
| First index of 7,330 files (105,036 chunks) | 8 min 44 s | 6 min 39 s | |
| The same per 10,000 files | **11.9 min** | **9.1 min** | 5 min, **missed** |
| Opening the same repository again, nothing changed | 0.4 s | 0.2 s | |
| A typed question, model included, p95 | 15 ms | 12 ms | 150 ms, met |
| Both searches in 100,000 random chunks, p95 | 110 ms | 110 ms | 150 ms, met |
| Memory of an index of 100,000 chunks | 417 MB | 417 MB | 500 MB, met |
| Its size on disk | 259 MB | 259 MB | |

Memory of the whole process with three copies of the model is about 1.3 GB while it indexes 105,036
chunks. Files: [`docs/results/perf/search-epyc-9v74`](../perf/search-epyc-9v74) and
[`search-xeon-6973p`](../perf/search-xeon-6973p).

Files for the quality numbers: `validation-128.json` (shipped setting) and `validation-256.json`. The workflow
[`search-eval.yml`](../../../.github/workflows/search-eval.yml) repeats the measurement.

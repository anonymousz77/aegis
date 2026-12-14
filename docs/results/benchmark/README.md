# Comparison with other scanners

Run of 2026-12-14 on GitHub (workflow *Scanner comparison*, seed 4242). gitleaks 8.30.1, TruffleHog 3.100.1
and detect-secrets 1.5.0 with their default rules, and Aegis 1.0.0, read the same folder: 1,450 generated
credentials placed into files, and 2,044 real files from the 27 test repositories the model never saw.

| | Credentials found | Found, invented vendors | Clean files with a false alarm, per 1,000 | Precision | F1 |
|---|---:|---:|---:|---:|---:|
| **Aegis** | **99.4%** | **100%** | 5.4 (11 files) | 94.9% | **97.1%** |
| Aegis, high severity only | 77.4% | 88% | **1.5** (3 files) | **98.5%** | 86.7% |
| Aegis without the model | 79.4% | 82% | 380.6 (778 files) | 5.7% | 10.6% |
| gitleaks | 61.9% | 44% | 3.4 (7 files) | 95.7% | 75.2% |
| TruffleHog | 39.4% | 0% | 3.9 (8 files) | 96.0% | 55.8% |
| detect-secrets | 61.7% | 42% | 24.0 (49 files) | 29.0% | 39.4% |

With every finding counted, Aegis finds the most, and gitleaks and TruffleHog alarm slightly fewer clean
files. 11 files against 7 is within chance. One of the 11 is an example URL with a password in a
manual, reported at low severity; until version 1.0.0 such URLs were left out. That change is why the
comparison ran a second time: the first run, with the same model, had 10 files (4.9 per 1,000). The model and its thresholds were
not changed after either run. With high severity only, Aegis has the fewest false alarms and
still finds more than the others.

## Why this comparison favours Aegis

*   **The credentials come from our own generator**, the same one that made the training data. The seeds and the
    files are different, the formats are not. The fairest column is the one for invented vendors, which
    nobody has a rule for, but it has 50 credentials only.
*   **TruffleHog is built to check what it finds online**, and reports some credentials only together with
    their counterpart, such as an AWS key ID with its secret. Checking was switched off for all tools, because no
    tool may send a candidate anywhere.
*   **The clean files are the repositories Aegis is measured on**, and nobody tuned it on them. But a
    hard-coded example key in a test counts as a false alarm, also when reporting it is right.

What a credential is worth on real leaks has not been measured for any of the tools.

## How it is scored

A credential counts as found when a tool reports anything on its line. Every other finding in a real file
is a false alarm. Findings in our own template files are counted apart (`fp_in_templates`), since a rule that
dislikes one line of a template would count dozens of times.

## By family

Share of the credentials found:

| Family | Credentials | Aegis | gitleaks | TruffleHog | detect-secrets |
|---|---:|---:|---:|---:|---:|
| AI providers | 140 | 100% | 67% | 71% | 66% |
| AWS | 80 | 100% | 58% | 0% | 56% |
| Chat | 140 | 100% | 67% | 45% | 73% |
| DevOps | 300 | 99% | 68% | 54% | 48% |
| Google | 100 | 100% | 41% | 19% | 55% |
| Messaging | 140 | 98% | 68% | 41% | 65% |
| Payments | 140 | 100% | 61% | 9% | 56% |
| Version control | 180 | 100% | 91% | 78% | 92% |
| Generic (passwords, framework keys) | 180 | 98% | 30% | 9% | 56% |
| Invented vendors | 50 | 100% | 44% | 0% | 42% |

## Files

| File | Content |
|---|---|
| `summary.csv`, `per_family.csv` | the figures above |
| `*.findings.json` | every finding of every tool as file, line and rule, without the value |
| `truth.json` | where the generated credentials are |
| `corpus.json`, `versions.json`, `timings.json` | size of the corpus, versions, seconds per tool |

Rebuild: start the workflow [`benchmark.yml`](../../../.github/workflows/benchmark.yml), or see
[`ml/README.md`](../../../ml/README.md).

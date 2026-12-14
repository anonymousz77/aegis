# Stage-2 results

Final run of 2026-12-13, seed 7, feature schema v6 (71 features). Shipped model: gradient-boosted
trees (`agnostic/lgbm`, 408 trees, 1.4 MB as ONNX).

Everything was decided on the validation repositories: model family, feature set and both
thresholds. The 15 test repositories were scored once, after those decisions.

## Result on repositories the model never saw

6,270 clean files from 15 repositories, and 8,581 generated credentials placed into files of those
repositories and into template kinds the model never trained on.

| | Stage 1 alone (rules + entropy) | Stage 1 + model | Target |
|---|---:|---:|---:|
| Credentials found | 74.5% | **99.3%** | – |
| Credentials reported with high severity | – | **95.9%** | – |
| Clean files that raise a false alarm, per 1,000 | 313.9 (1,968 files) | **4.6** (29 files) | 5 |
| Clean files that raise a *high-severity* false alarm, per 1,000 | – | **0.6** (4 files) | 1 |
| Benign strings reported, of 89,562 | 14,528 | **40** | – |

Both false-alarm targets were met. They are small counts: with 29 files, the 95% interval is roughly
3.2 to 6.6 per 1,000 even if files were independent, and files of one repository are not. The
thresholds were therefore set with a margin: on validation they stay within the target in 90% of
random sets of 15 repositories. A single repository can still lie above it.

![Credentials found against false alarms](alarm_curve.png)

The horizontal axis is logarithmic above 1 and linear below.

## By credential family

Found by the model alone; "new family" means the family was removed from training and validation
and the model was trained again (leave one family out).

| Family | Credentials | Found | Found as a new family |
|---|---:|---:|---:|
| AI providers | 898 | 99.9% | 99.8% |
| AWS | 464 | 100% | 89.4% |
| Chat | 843 | 100% | 99.1% |
| DevOps | 1,849 | 99.9% | 99.7% |
| Google | 629 | 100% | 100% |
| Messaging | 856 | 100% | 96.5% |
| Payments | 864 | 100% | 99.4% |
| Version control | 1,106 | 99.9% | 99.5% |
| **Generic** (passwords, passphrases, framework keys) | 1,072 | **94.6%** | **58.7%** |

![Leave-one-family-out recall](lofo.png)

Another 600 test credentials have formats of vendors that were invented for the test. All were found.

## What does not work well

*   **Passwords.** One in five is missed: random passwords are found 78% of the time, human-style ones
    78%, Django secret keys 94%. Almost all of these misses happen before the model: the extractor
    does not propose a string when neither its shape nor its surroundings suggest a credential. It
    accounts for 57 of the 62 missed credentials.
*   **A model that has never seen passwords finds 59% of them.** The generic family has no shape to
    recognise, so it has to be in the training data.
*   **Provider-neutral features did not close the gap to unseen families.** They were introduced for
    that purpose. Mean recall on a held-out family is 93.6% with them, 93.9% for the variant that is
    allowed to see vendor prefixes, and 93.5% when invented vendors are added to training. The neutral
    variant ships because it needs no vendor identity, not because it generalises better.
*   **LightGBM and scikit-learn are a tie.** All six candidates found 99.2% to 99.3% of the test
    credentials, with 3.5 to 4.9 alarmed files per 1,000.

## A transformer instead of trees

A small transformer that reads the string and its surroundings as characters was trained on the same
splits and compared on validation, at the same false-alarm budget ([`transformer.json`](transformer.json)).

| Validation | Found | Clean files alarmed, per 1,000 | 64 candidates, p95 |
|---|---:|---:|---:|
| **Trees (shipped)** | 99.5% | 2.8 | budget 1 ms, [measured here](../perf) |
| Transformer, characters only | 87.4% | 3.1 | 9.6 ms |
| Transformer, characters and the 71 features | 99.2% | 3.7 | 10.3 ms |

It lost on all three counts and was not scored on the test repositories.

## How to read these numbers

*   **The credentials are generated, the clean files are real.** Generated credentials follow
    the published formats, but their surroundings are more regular than in real leaks. Recall on
    real leaks is likely lower. No dataset of real leaked credentials was used.
*   **"Clean" files are assumed clean.** Documentation and tests of popular projects do contain
    hard-coded example keys. They count as false alarms here, even when reporting them is right.
    In training, 686 such look-alikes were left out so as not to teach the model that they are
    harmless; validation and test keep them.
*   **Strings that match a vendor rule were removed from the benign data** (266 of about 616,000),
    because they are mostly example keys. Aegis reports every vendor-rule match whatever the model
    says, so false alarms of the rules themselves are not part of this measurement.

## History

Every version was scored on test repositories that nobody had looked at before. Its mistakes were then
studied, which used those repositories up: they moved to training and validation, and new ones became
the test set. The columns are measured on different files and show the direction, not an exact factor.

| On its own test repositories | First model | Second | This model |
|---|---:|---:|---:|
| Source repositories | 34 | 69 | 84 |
| Threshold chosen by | 95% precision | false-alarm budget | the budget with a margin |
| Credentials found | – | 96.1% | **99.3%** |
| Passwords found (random / human-style) | – | 46% / 54% | **78% / 78%** |
| False alarms per 1,000 clean files | 537 | 10.9, in 6.8 files | **6.4, in 4.6 files** |
| High-severity: files per 1,000 | – | 2.0 | **0.6** |

The first model was not good enough to ship. The second missed both targets (5 and 1): its thresholds
met them exactly on validation, which left no room for other repositories. The third got that margin, 15 more repositories, and an extractor that also proposes unquoted values and passwords in code
and URLs.

## Files

| File | Content |
|---|---|
| `final-run.log` | output of the final run; only the folder name in the last line was shortened |
| `metrics.json` | all figures, validation and test |
| `alarm_curve.csv`, `pr_curve.csv`, `reliability.csv` | curves on the test data |
| `per_family_recall.csv`, `per_format_recall.csv` | recall by family and by each credential format |
| `lofo.csv` | leave-one-family-out, all variants |
| `negatives_by_type.csv`, `negatives_summary.json` | benign strings by type and by repository |
| `transformer.json` | the transformer experiment |

Rebuild: [`ml/README.md`](../../../ml/README.md).

# Stage-2 results

Final run of 2026-12-14, seed 7, feature schema v8 (79 features). Shipped model: gradient-boosted
trees from scikit-learn (`agnostic_novel/hgb`, 558 trees, 2.0 MB as ONNX).

Everything was decided on the validation repositories: model family, feature set and both
thresholds. The 27 test repositories were scored once, after those decisions. The
[comparison with other scanners](../benchmark/README.md) uses files of the same repositories and ran again for version 1.0.0.

## Result on repositories the model never saw

10,878 clean files from 27 repositories, and 8,581 generated credentials placed into files of those
repositories and into template kinds the model never trained on.

| | Stage 1 alone (rules + entropy) | Stage 1 + model | Target |
|---|---:|---:|---:|
| Credentials found | 73.6% | **99.1%** | 95% |
| Credentials reported with high severity | – | **77.8%** | – |
| Clean files that raise a false alarm, per 1,000 | 311.2 (3,385 files) | **3.95** (43 files) | 5 |
| Clean files that raise a *high-severity* false alarm, per 1,000 | – | **0.92** (10 files) | 1 |
| Benign strings reported, of 170,604 | 29,095 | **124** | – |

Both false-alarm targets were met. They are small counts: if files were independent, the 95% intervals
would be 2.9 to 5.3 and 0.4 to 1.7 per 1,000, and files of one repository are not independent. So the
targets hold for this set of repositories, not for every set. A single repository can lie far above them,
which is what happened to the model before this one (see [History](#history)).

The price of the second target is the severity: 1,827 of the 8,500 credentials found are
reported as a warning and not as high severity.

![Credentials found against false alarms](alarm_curve.png)

The horizontal axis is logarithmic above 1 and linear below.

## By credential family

"New family" means the family was removed from training and validation and the model was trained again
(leave one family out).

| Family | Credentials | Found | Found as a new family |
|---|---:|---:|---:|
| AI providers | 898 | 99.9% | 99.8% |
| AWS | 464 | 99.8% | 73.9% |
| Chat | 843 | 99.9% | 88.7% |
| DevOps | 1,849 | 99.5% | 97.6% |
| Google | 629 | 100% | 99.0% |
| Messaging | 856 | 98.7% | 81.9% |
| Payments | 864 | 99.7% | 97.9% |
| Version control | 1,106 | 99.9% | 99.2% |
| **Generic** (passwords, passphrases, framework keys) | 1,072 | **95.0%** | **32.8%** |

![Leave-one-family-out recall](lofo.png)

Another 600 test credentials have formats of vendors that were invented for the test. All were found.

## By the name next to the value

| The value is assigned to | Credentials | Found |
|---|---:|---:|
| a name that says so, such as `api_key` | 5,081 | 99.8% |
| a name that says nothing, such as `value` | 2,548 | 98.5% |
| no name | 952 | 96.6% |

## What does not work well

*   **Passwords.** Random passwords are found 91% of the time, human-style ones, passphrases and Django
    secret keys 95%.
*   **Bare hex keys.** A secret of hex digits looks like a checksum. 90% are found.
*   **Passwords in URLs below the threshold** count as not reported in the figures above. Aegis lists them at low severity
    when the URL points to a real server, which adds a few low findings. The [comparison](../benchmark) includes them.
*   **Hashes and IDs whose name says nothing.** A commit hash in a variable called `release`, or a UUID called
    `merchant` next to an API key, can be reported with medium severity. `releaseCommit` is not.
*   **Two gaps in what is proposed to the model**, found in review after training and left for the next model,
    because it has to be trained on the same proposals: a token behind a lower-case `authorization: bearer`,
    and a value in an unquoted query string such as `?a=1&api_key=…`, which is reported together with the
    parameter before it.
*   **A model that has never seen passwords finds 33% of them.** The generic family has no shape to
    recognise, so it has to be in the training data. AWS (74%), messaging (82%) and chat (89%) also depend
    on their own examples.
*   **Provider-neutral features did not close the gap to unseen families.** They were introduced for
    that purpose. Mean recall on a held-out test family is 85.7% with them and with invented vendors in training,
    85.9% without those vendors, and 87.7% for the variant that is allowed to see vendor prefixes. The neutral
    variant ships because it needs no vendor identity, not because it generalises better.
*   **Unseen families got harder.** The third model found 93.6% of them on average. This one has seen
    three times as many kinds of benign strings and is more careful with what it does not know.
*   **LightGBM and scikit-learn are a tie.** All six candidates found 98.8% to 99.4% of the test
    credentials, with 3.4 to 4.5 alarmed files per 1,000. Of the two trained with the chosen
    features, the shipped one was ahead on validation by one credential.

## A transformer instead of trees

A small transformer that reads the characters of the string was trained on the same
data on GitHub and compared on validation, at the same false-alarm budget ([`transformer.json`](transformer.json)).

| Validation | Found | Clean files alarmed, per 1,000 | 64 candidates, p95 |
|---|---:|---:|---:|
| **Trees (shipped)** | 99.0% | 2.9 | [0.5 ms](../perf/scan.json) |
| Transformer, characters only | 78.5% | 3.4 | 22.9 ms |
| Transformer, characters and the 79 features | 96.1% | 3.2 | 24.1 ms |

It lost on all three counts and was not scored on test repositories. It had a fixed and short training (less than
an hour on four CPU cores); a large one might do better, but not within 1 ms.

## How to read these numbers

*   **The credentials are generated, the clean files are real.** Generated credentials follow
    the published formats, but their surroundings are more regular than in real leaks. Recall on
    real leaks is likely lower. No dataset of real leaked credentials was used.
*   **"Clean" files are assumed clean.** Documentation and tests of popular projects do contain
    hard-coded example keys. They count as false alarms here, even when reporting them is right.
    In training, 1,090 such look-alikes were left out so as not to teach the model that they are
    harmless; validation and test keep them.
*   **Strings that match a vendor rule were removed from the benign data** (358 of about 1.76 million),
    because they are mostly example keys. Aegis reports every vendor-rule match whatever the model
    says, so false alarms of the rules themselves are not part of this measurement.

## History

Every version was scored once, on test repositories that nobody had looked at before. Its mistakes were then
studied, which used those repositories up: they moved to training and validation, and new ones became
the test set. The columns are measured on different files and show the direction, not an exact factor.

| On its own test repositories | First model | Second | Third | Fourth | This model |
|---|---:|---:|---:|---:|---:|
| Source repositories | 34 | 69 | 84 | 99 | 259 |
| Test repositories | – | 15 | 15 | 15 | 27 |
| Threshold chosen by | 95% precision | false-alarm budget | the budget with a margin | the same | the same |
| Credentials found | – | 96.1% | 99.3% | 99.7% | **99.1%** |
| Passwords found (random / human-style) | – | 46% / 54% | 78% / 78% | 91% / 97% | **91% / 95%** |
| Clean files with a false alarm, per 1,000 | – | 6.8 | 4.6 | 13.0 | **3.95** |
| High-severity: files per 1,000 | – | 2.0 | 0.6 | 1.7 | **0.92** |

*   The first model raised 537 alarms per 1,000 files and was not good enough to ship.
*   The second missed both targets: its thresholds met them exactly on validation, which left no room.
*   The third got that margin and an extractor that also proposes unquoted values and passwords in code and URLs.
*   The fourth proposed more kinds of strings, and missed both targets again. Validation had promised 3.4 files
    per 1,000. Single repositories repeated one look-alike in dozens of files, such as a project
    identifier in 29 files of one of them, and 27 validation repositories were too few to show that.
*   The fifth learned from 160 more repositories and has smaller trees. Project identifiers in braces are no
    longer proposed, and four new features tell public values from secrets, such as whether the name means
    something public (`projectId`, `checksum`).

Five settings of the trees were compared for it on validation only;
[ADR-0003](../../adr/0003-stage2-model-family.md) has the table.

## Files

| File | Content |
|---|---|
| `final-run.log` | output of the final run |
| `metrics.json` | all figures; `in_distribution` holds the test result |
| `alarm_curve.csv`, `pr_curve.csv`, `reliability.csv` | curves on the test data |
| `per_family_recall.csv`, `per_format_recall.csv`, `per_name_recall.csv` | recall by family, by credential format and by the kind of name |
| `lofo.csv` | leave-one-family-out, all variants |
| `negatives_by_type.csv`, `negatives_summary.json` | benign strings by type and by repository |
| `transformer.json` | the transformer experiment |

Rebuild: [`ml/README.md`](../../../ml/README.md).

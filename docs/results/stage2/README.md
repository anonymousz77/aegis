# Stage-2 results

Final run of 2026-12-13, seed 7, feature schema v4 (71 features). Shipped model: gradient-boosted
trees (`agnostic/hgb`, 251 trees, 870 KB as ONNX).

Everything was decided on the validation repositories: model family, feature set and both
thresholds. The 15 test repositories were scored once, after those decisions.

## Result on repositories the model never saw

7,073 clean files from 15 repositories, and 8,581 generated credentials placed into files of those
repositories and into template kinds the model never trained on.

| | Stage 1 alone (rules + entropy) | Stage 1 + model | Target |
|---|---:|---:|---:|
| Credentials found | 74.4% | **96.1%** | – |
| Clean files that raise a false alarm, per 1,000 | 309.8 (2,191 files) | **6.8** (48 files) | 5 |
| Clean files that raise a *high-severity* false alarm, per 1,000 | – | **2.0** (14 files) | 1 |
| Benign strings reported, of 239,400 | 45,028 | **77** | – |

**Both false-alarm targets were missed.** The thresholds were set to stay under 5 and 1 per 1,000
on validation, where they gave 4.8 and 1.0. On the test repositories the same thresholds gave 6.8
and 2.0. With 48 files, the 95% interval is roughly 5.1 to 9.0 even if files were independent,
and files of one repository are not. The thresholds stay as they are: moving them now would be
tuning on the test data.

![Credentials found against false alarms](alarm_curve.png)

## By credential family

Found by the model alone; "new family" means the family was removed from training and validation
and the model was trained again (leave one family out).

| Family | Credentials | Found | Found as a new family |
|---|---:|---:|---:|
| AI providers | 898 | 97.7% | 97.6% |
| AWS | 464 | 96.6% | 91.8% |
| Chat | 843 | 97.7% | 96.3% |
| DevOps | 1,849 | 97.8% | 97.8% |
| Google | 629 | 97.5% | 97.5% |
| Messaging | 856 | 97.1% | 93.3% |
| Payments | 864 | 95.7% | 95.7% |
| Version control | 1,106 | 97.6% | 97.4% |
| **Generic** (passwords, passphrases, framework keys) | 1,072 | **83.3%** | **60.0%** |

![Leave-one-family-out recall](lofo.png)

## What does not work well

*   **Passwords.** Strong random passwords are found 46% of the time, human-style passwords 54%,
    Django secret keys 65%. Most of these misses happen before the model: the extractor never
    proposes the string when neither its shape nor its surroundings suggest a credential.
*   **Provider-neutral features did not close the gap to unseen families.** They were introduced for
    that purpose. Mean recall on a held-out family is 91.9% with them, 91.9% for the variant that is
    allowed to see vendor prefixes, and 91.8% when invented vendors are added to training. The three
    are the same within noise. The neutral variant ships because it needs no vendor identity, not
    because it generalises better.
*   **LightGBM and scikit-learn are a tie.** Every variant and both libraries land within 0.1 points
    of each other on credentials found. On the test data LightGBM had slightly fewer false alarms
    (5.7); the choice had been made on validation and was not changed.

## How to read these numbers

*   **The credentials are generated, the clean files are real.** Generated credentials follow
    the published formats, but their surroundings are more regular than in real leaks. Recall on
    real leaks is likely lower. No dataset of real leaked credentials was used.
*   **"Clean" files are assumed clean.** Documentation and tests of popular projects do contain
    hard-coded example keys. They count as false alarms here, even when reporting them is right.
    In training, 640 such look-alikes were left out so as not to teach the model that they are
    harmless; validation and test keep them.
*   **Strings that match a vendor rule were removed from the benign data** (247 of about 530,000),
    because they are mostly example keys. Aegis reports every vendor-rule match whatever the model
    says, so false alarms of the rules themselves are not part of this measurement.

## History

| | First model | This model |
|---|---|---|
| Features | 57 | 71 |
| Source repositories | 34 | 69 |
| Threshold chosen by | 95% precision on validation | false-alarm budget on clean files |
| False alarms per 1,000 clean files, on its own test repositories | 537 alarms | 10.9 alarms, in 6.8 files |

The first model was not good enough to ship. Its false alarms were then studied, which
used up its test repositories: they moved to training and validation, and 15 repositories that
nobody had looked at became the new test set. The two columns are therefore measured on different
files and show the direction, not an exact factor.

The final run was stopped by low memory several times during training and continued from saved
models; none of those attempts had reached the test data. After scoring the test data it stopped
once more, before writing `metrics.json`. The test data was not scored again: `metrics.json` holds
the figures that run printed (`final-run.log`), and `python -m aegis_ml.finish_report` shows how it
was put together.

## Files

| File | Content |
|---|---|
| `final-run.log` | output of the final run; only local folder names in the closing error were shortened |
| `metrics.json` | all figures, validation and test |
| `alarm_curve.csv`, `pr_curve.csv`, `reliability.csv` | curves on the test data |
| `per_family_recall.csv`, `per_format_recall.csv` | recall by family and by each credential format |
| `lofo.csv` | leave-one-family-out, all variants |
| `negatives_by_type.csv`, `negatives_summary.json` | benign strings by type and by repository |

Rebuild: [`ml/README.md`](../../../ml/README.md).

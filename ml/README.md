# Aegis stage-2 pipeline (`ml/`)

Trains the classifier that decides which stage-1 candidates are credentials.
Everything here is offline developer tooling; nothing in `ml/` ships in the
extension except the exported `models/stage2.onnx` and its metadata.

Design decisions: [ADR-0001](../docs/adr/0001-two-stage-detection.md) (decision
rule), [ADR-0002](../docs/adr/0002-single-source-features.md) (features are
computed by the shipped TypeScript code), [ADR-0003](../docs/adr/0003-stage2-model-family.md)
(model family), [ADR-0012](../docs/adr/0012-dataset-policy.md) (no generated
secret is ever committed). Results: [`docs/results/stage2/`](../docs/results/stage2/).

## Requirements

- [uv](https://docs.astral.sh/uv/) and Python 3.11 or 3.12
- Node.js 22 (the features come from `out/ml/featurize.cjs`, built from `src/`)
- `gh` authenticated (the cloner checks every source repository's license through the GitHub API)
- About 15 GB of free disk for the clones and datasets

```sh
cd ml
uv sync --extra bench          # creates the virtual environment
export AEGIS_DATA_DIR=/path/to/scratch   # default: ~/.cache/aegis-ml
make all                        # clone → mine → generate → final evaluation → export
make evaluate                   # while changing things: validation only, no test number is computed
make test lint typecheck
```

## Pipeline

| Step | Module | Output |
|---|---|---|
| Clone 259 permissively licensed repositories at pinned commits | `aegis_ml.mine.clone` | `$AEGIS_DATA_DIR/repos/`, `sources.lock.json` (committed) |
| Mine hard negatives: every candidate the shipped extractor proposes in sampled files (≤ 600 files and ≤ 4 lockfiles per repository), minus vendor-rule overlaps | `aegis_ml.mine.extract` | `negatives.parquet`, `files.parquet`, `docs/results/stage2/negatives_summary.json` |
| Generate positives: 70 credential formats in 9 provider families (GitHub and npm tokens carry valid CRC32 checksums) plus procedurally generated "novel vendor" formats, placed into real files of the same split or into 12 template kinds | `aegis_ml.generators`, `aegis_ml.inject`, `aegis_ml.build_positives` | `positives.parquet` |
| Train HistGradientBoosting and LightGBM, isotonic calibration and threshold on the validation split, in-distribution and leave-one-family-out evaluation, three feature ablations; with `--final` also the test repositories, once | `aegis_ml.evaluate` | `docs/results/stage2/*.json, *.csv, *.png` |
| Export the selected model | `aegis_ml.export` | `models/stage2.onnx`, `models/stage2.meta.json`, `test/fixtures/stage2/feature-parity.json` |

### Splits and leakage control

Whole repositories are assigned to `train`, `val` or `test` in `sources.yaml`.
A positive placed into a real file takes that file's repository split;
template positives use template kinds that belong to one split only, so test
templates are kinds the model never trained on. `dataset.check_no_leakage`
fails the run if any repository contributes to two splits.

### Ablations

| Variant | Features | Purpose |
|---|---|---|
| `vendor_identity` | the 79 schema features + vendor-rule flag + one-hot of the token's first four characters | reproduces a model that memorises provider identity |
| `agnostic` | the 79 provider-agnostic schema features | the shipped feature set |
| `agnostic_novel` | as `agnostic`, training adds procedurally generated novel-vendor credentials | tests whether structural augmentation closes the out-of-distribution gap |

Leave-one-family-out (LOFO) retrains each variant without one provider family
(in both `train` and `val`) and measures recall on that family's test secrets.

## What is committed and what is not

Committed: code, `sources.yaml` / `sources.lock.json` (repository, commit,
SPDX license), aggregated metrics and plots, the ONNX model, and a parity
fixture whose source text is split into ≤ 6-character pieces so no
credential-shaped string is ever contiguous in the repository.

Never committed: generated credentials, the datasets, the clones.

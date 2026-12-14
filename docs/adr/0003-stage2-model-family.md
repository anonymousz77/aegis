# ADR-0003: Gradient-boosted trees for stage-2; transformer only if it wins within budget

*   Status: Accepted
*   Date: 2026-12-11

## Context

Stage-2 runs on every candidate on every save, in the extension host, the CLI and the browser.
Budget: p95 < 1 ms per batch of 64 candidates natively; the model must run in onnxruntime-web.
Features are dense, heterogeneous floats (79 in schema v8: counts, ratios, booleans).

## Decision

*   Default model: gradient-boosted decision trees. We train both scikit-learn
    `HistGradientBoostingClassifier` and LightGBM, select by the credentials found on validation within the false-alarm budget, export with
    skl2onnx / onnxmltools (`zipmap=False`, ai.onnx.ml `TreeEnsembleClassifier`), and calibrate with
    isotonic regression on a held-out validation split (stored as a lookup table in
    `stage2.meta.json`, applied in TS).
*   A spike on 2026-12-11 confirmed both converters' output runs in onnxruntime-web 1.31.1 (WASM)
    and onnxruntime-node 1.31.1 with identical probabilities (0.08–0.14 ms/run WASM, 0.03 ms native,
    453 KB model for 200 trees).
*   Experiment: a tiny character-level transformer trained on the same splits, exported to int8 ONNX.
    It ships only if it beats the GBM on both ID PR-AUC and mean LOFO recall **and** meets the latency
    budget. The comparison is published either way.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Logistic regression | Tiny, calibrated by default | Cannot model interactions (e.g. hex charset × lockfile path) |
| Random forest | Robust, little tuning | Larger models for equal accuracy; worse calibration |
| **GBM (chosen)** | Best accuracy on tabular features; fast; ONNX-native ops | Needs calibration; trees can over-fit vendor-specific structure (mitigated by provider-agnostic features + LOFO) |
| Char transformer | Learns raw-string patterns | 10–100× slower; larger; harder to explain — experiment only |

## Consequences

*   The scorer API is model-agnostic (`score(features[][]) → p[]`), so a transformer could replace the
    GBM without touching callers.

## Outcome (2026-12-14)

*   The histogram-based trees of scikit-learn ship (558 trees). They and LightGBM tie: on validation they were
    one credential of 8,393 ahead, which decides under the rule fixed beforehand. LightGBM trains four times faster
    and gave more of its findings high severity (82% against 75%), which the rule does not count.
*   Selection by PR-AUC was dropped: every candidate scores above 0.99, so it says nothing about
    the number of false alarms a user sees. The thresholds come from a budget of clean files that
    may raise an alarm (5 per 1,000 for a warning, 1 per 1,000 for high severity).
*   A budget met exactly on validation was exceeded on the test repositories of the second model (6.8
    and 2.0 per 1,000). Since then the thresholds have to hold in 90% of 4,000 random sets of 15
    validation repositories. That is no guarantee either: the fourth model exceeded the budget again, because
    single repositories repeat one look-alike in dozens of files. The fifth, with 52 validation repositories instead
    of 27, kept to both budgets (3.95 and 0.92 per 1,000). See [the results](../results/stage2/README.md).
*   Five settings of the trees were tried on the 52 validation repositories of the fifth model, all with LightGBM
    because it trains faster ([figures](../results/stage2/tree-settings.csv)). The chosen setting was then used for both
    kinds of trees. The shipped scikit-learn trees have their own validation figures: 99.0% found, 2.85 alarmed clean
    files per 1,000, and 86.9% on families never trained on ([metrics](../results/stage2/metrics.json)). "Bare
    hashes" are benign strings that look like a key and have no name; a lower weight makes the model less
    sure that such a string is harmless.

    | LightGBM trees | Weight of bare hashes | Found | Clean files alarmed, per 1,000 | Found in a family never trained on, mean |
    |---|---:|---:|---:|---:|
    | 47 leaves, 30 examples each | 1 | 99.0% | 2.76 | 88.0% |
    | 47 leaves, 30 examples each | 0.25 | 98.9% | 3.30 | 88.3% |
    | 95 leaves, 60 examples each | 1 | 99.1% | 3.13 | 88.0% |
    | 95 leaves, 60 examples each | 0.25 | 99.0% | 3.22 | 88.2% |
    | **23 leaves, 100 examples each** | **0.25** | 98.9% | 3.22 | **89.2%** |

    The first two figures are equal within the noise, so the last column decided.
*   Features are rounded to six decimals inside the shared feature code. Training data was stored that
    way while the extension used full precision, which moved one parity-test score by 0.034.
*   The character-level transformer lost. On the validation data of the fifth model, at the same budget, it found
    78.5% from the characters alone and 96.1% with the 79 features added, against 99.0% for the trees. Its p95 for
    64 candidates was 23 ms, against a budget of 1 ms ([figures](../results/stage2/transformer.json)).

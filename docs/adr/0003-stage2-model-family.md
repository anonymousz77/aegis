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

## Outcome (2026-12-13)

*   LightGBM ships, with 408 trees. The libraries tie: on validation all six candidates find 99.3% to
    99.5% of the credentials at the same false-alarm budget.
*   Selection by PR-AUC was dropped: all six candidates score 0.999 or more, so it says nothing about
    the number of false alarms a user sees. The thresholds come from a budget of clean files that
    may raise an alarm (5 per 1,000 for a warning, 1 per 1,000 for high severity).
*   A budget met exactly on validation was exceeded on the test repositories of the second model (6.8
    and 2.0 per 1,000). The thresholds now have to hold in 90% of 4,000 random sets of 15
    validation repositories. The third model stays within both limits on new test repositories (4.6 and
    0.6). See [the results](../results/stage2/README.md).
*   Features are rounded to six decimals inside the shared feature code. Training data was stored that
    way while the extension used full precision, which moved one parity-test score by 0.034.
*   The character-level transformer lost. On validation, at the same budget, it finds 87.4% from the
    characters alone and 99.2% with the 71 features added, against 99.5% for the trees, with more false
    alarms. Its p95 for 64 candidates is 10 ms, ten times the budget
    ([figures](../results/stage2/transformer.json)).

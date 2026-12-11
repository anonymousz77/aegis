# ADR-0003: Gradient-boosted trees for stage-2; transformer only if it wins within budget

*   Status: Accepted
*   Date: 2026-12-11

## Context

Stage-2 runs on every candidate on every save, in the extension host, the CLI and the browser.
Budget: p95 < 1 ms per batch of 64 candidates natively; the model must run in onnxruntime-web.
Features are ~45 dense, heterogeneous floats (counts, ratios, booleans).

## Decision

*   Default model: gradient-boosted decision trees. We train both scikit-learn
    `HistGradientBoostingClassifier` and LightGBM, select by validation PR-AUC, export with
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

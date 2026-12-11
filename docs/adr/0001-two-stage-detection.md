# ADR-0001: Two-stage secret detection; rules are never suppressed by the model

*   Status: Accepted
*   Date: 2026-12-11

## Context

Stage-1 (shipped in M2) combines vendor regexes (gitleaks / detect-secrets patterns) with an
entropy gate and context signals. Vendor rules are precise; the entropy path is where false
positives come from (hashes, UUIDs, integrity strings, base64 assets). We are adding a learned
stage-2 and must decide how much authority it gets.

## Decision

*   Stage-1 produces two kinds of candidates: **rule hits** and **generic candidates** (tokens of
    secret-like shape, length ≥ 16, outside rule spans; up to 2,000 per file).
*   Stage-2 scores both. **Generic candidates are reported only if the calibrated probability is ≥ τ.**
*   **Rule hits are always reported.** Stage-2 attaches its probability and may lower severity by
    one step only when p < 0.05 *and* a context signal (test path, example identifier, placeholder)
    agrees.
*   If stage-2 is disabled or fails to load, generic candidates fall back to the stage-1 entropy gate.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Model decides everything (rules become features) | One decision surface; could cut rule FPs on fixtures | A model error hides a real `ghp_…` token; rule identity as a feature caused the OOD gap |
| Stage-2 only on entropy hits (current gate) | Fewer model calls | Misses short or low-entropy credentials the gate drops; caps achievable recall |
| **Chosen: rules authoritative, model filters generic candidates** | Precision from the model where FPs live; recall of rules preserved | Rule false positives (e.g. example keys) still need allowlists/known-example lists |

## Consequences

*   Recall on known vendors never regresses because of the model.
*   Precision work focuses on generic candidates, which is where the evaluation reports it.
*   The decision function is pure (`core/secrets/stage2.ts`) and unit-tested independently of ONNX.

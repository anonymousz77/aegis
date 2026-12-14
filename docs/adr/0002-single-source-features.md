# ADR-0002: Stage-2 features implemented once, in TypeScript

*   Status: Accepted
*   Date: 2026-12-11

## Context

The model is trained in Python and served in TypeScript (extension, CLI, browser). Any difference
between the training-time and serving-time feature code is silent skew: the model sees inputs at
serving time that it never saw in training, and accuracy drops without any error.

## Decision

Features live only in `src/core/secrets/features.ts` (schema version recorded in the model's
`stage2.meta.json`). The Python pipeline never re-implements them: it streams candidate records as
JSONL into `node out/ml/featurize.cjs`, which runs the *same bundled code* the extension runs, and
reads feature vectors back. The serving code refuses a model whose `schema_version` or
`feature_names` differ from the compiled feature schema.

A parity fixture (`test/fixtures/stage2/`) is written by the pipeline: generated files, with every secret
stored in short pieces so that no scanner takes it for a real one, and the candidates, feature vectors and
probabilities of training time. A Vitest test asserts that the current code reproduces them.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Re-implement features in Python + parity test | Pure-Python pipeline, fast iteration | Two implementations to keep equal; parity tests only cover sampled inputs |
| Compute features inside the ONNX graph (string ops) | Single artifact | ONNX string ops are limited; regex/context features impossible; ORT-web support for string ops is partial |
| **Chosen: TS is the single source, Python calls Node** | No skew by construction; features usable in the browser | Pipeline needs Node + a build step; subprocess overhead (measured: amortised by batching JSONL) |

## Consequences

*   `make -C ml features` depends on `npm run build:ml`.
*   Changing a feature requires bumping `FEATURE_SCHEMA_VERSION` and retraining; CI fails otherwise.

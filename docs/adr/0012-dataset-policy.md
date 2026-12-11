# ADR-0012: Synthetic secrets are generated at runtime and never committed

*   Status: Accepted
*   Date: 2026-12-11

## Context

Stage-2 training needs tens of thousands of realistic credential strings. Committing them would
(1) trip GitHub push protection (it matches vendor prefixes and lengths, not validity), (2) make
the repository indistinguishable from a real leak for every other scanner, and (3) bloat the repo.
Hard negatives come from third-party code with licenses that must be honoured.

## Decision

*   Positives are generated deterministically from seeds by `ml/aegis_ml/generators`; datasets are
    rebuilt by `make -C ml data` and stored outside the repo (default `$AEGIS_DATA_DIR`).
*   Negatives are mined from a pinned list of repositories (`ml/sources.yaml`: URL, commit SHA,
    SPDX license). Only MIT, Apache-2.0, BSD-2/3-Clause, ISC and 0BSD repositories are used; the
    license is checked via the GitHub API *and* the LICENSE file at the pinned commit. Each mined
    candidate records `{repo, commit, path, line, license}`. Candidates matching any vendor rule are
    dropped from negatives to avoid label noise from documentation example keys.
*   Committed: generator and miner code, `sources.yaml`, per-type negative counts, aggregated
    metrics, PR-curve data, and test fixtures that contain feature vectors or tokens constructed from
    parts at runtime.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Commit the dataset | Exact reproducibility without code | Push-protection blocks; repo looks leaked |
| Use a public leaked-secrets dataset | Real distribution | Real credentials; ethically and legally unacceptable |
| **Regenerate from seeds + pinned sources (chosen)** | Reproducible, safe, licensed | Rebuild takes minutes and needs network for mining |

## Consequences

*   `ml/README.md` documents the exact rebuild; CI runs a reduced-size rebuild + training smoke test.

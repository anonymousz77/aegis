# ADR-0001: Two-stage secret detection; vendor rules are never suppressed by the model

*   Status: Accepted
*   Date: 2026-12-11; amended 2026-12-13 (passwords in URLs)

## Context

Stage-1 (shipped in M2) combines vendor regexes (gitleaks / detect-secrets patterns) with an
entropy gate and context signals. Vendor rules are precise; the entropy path is where false
positives come from (hashes, UUIDs, integrity strings, base64 assets). We are adding a learned
stage-2 and must decide how much authority it gets.

## Decision

*   Stage-1 produces two kinds of candidates: **rule hits** and **generic candidates** (tokens of
    secret-like shape, length ≥ 16, shorter ones behind a credential name or when they look like a
    password, outside rule spans; up to 2,000 per file).
*   Stage-2 scores both. **Generic candidates are reported only if the calibrated probability is ≥ τ.**
*   **Rule hits are always reported.** Stage-2 attaches its probability. The severity comes from
    the rule and the context (test path, example identifier); p < 0.05 together with such a signal only adds a
    note for the reader.
*   **A password inside a URL (`://user:password@`) is the exception.** That rule recognises a place,
    not a format: `postgres://app:app@localhost` matches it as well as a production login. The
    password is a generic candidate, and it raises a warning only if the model says so. A password the
    model does not believe in, such as `Welcome1`, is still listed with low severity when it goes to a
    real server: not for a local or example host, a word from a manual, or a test file. The rule stands on
    its own only where the model gave no score.
*   If the user switches stage-2 off, the stage-1 entropy gate decides on generic candidates.
*   If the model should be there and cannot be used, nothing decides in its place. The CLI stops with
    exit code 2. The editor reports the vendor rules only and says so in the status bar. The entropy
    gate would flood the user with false alarms, and a scan that quietly changes its rules cannot be
    compared with the one before.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Model decides everything (rules become features) | One decision surface; could cut rule FPs on fixtures | A model error hides a real `ghp_…` token; the model could come to depend on the rules it knows |
| Stage-2 only on entropy hits (current gate) | Fewer model calls | Misses short or low-entropy credentials the gate drops; caps achievable recall |
| **Chosen: rules authoritative, model filters generic candidates** | Precision from the model where FPs live; recall of rules preserved | Rule false positives (e.g. example keys) still need allowlists/known-example lists |

## Why the exception (2026-12-13)

In the first comparison with other scanners, 8 to 10 of the 23 clean files on which Aegis raised an
alarm came from this one rule: passwords such as `pass` or `test` in documentation and tests. The
same review found that its pattern, taken from detect-secrets, needed 45 seconds for 10 KB of
crafted text. It is now bounded, and `test/core/hostileInput.test.ts` keeps every step linear.

## Consequences

*   Recall on known vendors never regresses because of the model.
*   Precision work focuses on generic candidates, which is where the evaluation reports it.
*   The decision function is pure (`core/secrets/stage2.ts`) and unit-tested independently of ONNX.

# ADR-0009: Baseline and allowlist store salted HMAC fingerprints, never secrets

*   Status: Accepted
*   Date: 2026-12-11

## Context

Teams adopting a scanner on an existing codebase need to accept existing findings (baseline) and
mark intentional values (allowlist). These files are usually committed. Storing the raw value —
or a plain hash of a low-entropy value — would leak it.

## Decision

`.aegis-baseline.json` and `.aegis/allowlist.json` store `HMAC-SHA256(salt, ruleId + ":" + value)`
with a random 32-byte salt generated when the file is created. Matching is by fingerprint, so line
movement does not resurface baselined findings; file and line are stored for humans only. SARIF
output uses the same fingerprint as `partialFingerprints.aegisSecretHash/v1`.

Without a baseline there is no stored salt. Reports then use one derived from the normalised address
of `origin`, so a shallow CI checkout and a full clone of the same repository give a secret the same
fingerprint. That salt is guessable. A long random credential cannot be tried out all the same, but a short
password could be, so JSON and SARIF reports leave out the fingerprint of a value under 16 characters unless a
baseline supplies its random salt.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Store file:line | Human-readable | Breaks on every edit above the line |
| Plain SHA-256 of the value | Simple | Precomputed-table and dictionary attacks on short passwords |
| detect-secrets style (SHA-1 of value) | Ecosystem familiarity | Same weakness as plain hash |
| **Salted HMAC (chosen)** | Defeats precomputed tables; stable across edits | Salt is in the same file, so a targeted brute force of a *weak* password remains possible — documented; real fix is rotating the credential |

## Consequences

*   The baseline format is versioned (`version: 1`) and validated with a schema before use.
*   The rule ID is part of the fingerprint, and a value no rule knows has the ID `generic`. When a later release
    adds a rule for it, its fingerprint changes. So an entry with `generic` also covers findings of a rule.

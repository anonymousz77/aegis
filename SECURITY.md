# Security policy

## Report a vulnerability

Please do not open a public issue. Use
[a private report](https://github.com/anonymousz77/aegis/security/advisories/new) in this repository.
You get an answer within 48 hours; a confirmed vulnerability should be fixed within 14 days. Leave real
credentials out of the report.

Fixes go into the latest release.

## What Aegis promises

*   **Your code stays on your machine.** Detection, indexing and search run locally. There is no
    telemetry.
*   **One download.** The search model comes from one fixed address after you agree, and is used only if
    its SHA-256 matches. A guard blocks every other request and counts it: run *Aegis: Verify Offline
    Mode*. Detection needs no download.
*   **Findings are masked** in the editor, in the terminal and in SARIF and JSON reports. The baseline file holds
    salted fingerprints, not values.
*   **Credentials are blanked before code is indexed** for search. `.env` and key files are never read into
    the index.
*   **Folders you have not trusted** in VS Code are scanned for credentials, but nothing in them is run: no
    git command and no search index until you trust the folder.

Anything that breaks one of these is a vulnerability, and so is a file in a scanned repository that makes
Aegis run a command, write outside the folder or hang.

## What it does not protect you from

*   **It can miss a credential.** [The results](docs/results) say how often. Revoke a leaked key; removing it from
    the code is not enough.
*   **A fingerprint of a weak password can be guessed** by someone who has the baseline file
    ([ADR-0009](docs/adr/0009-baseline-fingerprints.md)).
*   **The command line runs git in the folder you point it at.** It switches off the repository settings that
    start programs, but only use it on repositories you would also run git in.

## Check a release

Packages are built by GitHub Actions from a tag and carry a build attestation:

```bash
gh attestation verify aegis-linux-x64-1.0.0.vsix --repo anonymousz77/aegis
```

[docs/DESIGN.md](docs/DESIGN.md) holds the threat model.

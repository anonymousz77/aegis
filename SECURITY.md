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
*   **One download.** The search model comes from fixed addresses on huggingface.co after you agree, and is used only if
    its SHA-256 matches. One module, the guard, is the only code that may connect. It refuses any other address
    and counts: run *Aegis: Verify Offline Mode*. The guard cannot see a request that does not go through it, so tests
    make sure there is none: they search the built files for other network code, and watch the connections during scans,
    indexing and search. Detection needs no download. The telemetry that ONNX Runtime brings along is switched off, and a
    test traces that it stays silent.
*   **Findings are masked** in the editor, in the terminal and in SARIF and JSON reports: at most the first and
    last two characters, and nothing of a value under 16. Of a URL with a password, only the password counts. The baseline file holds salted fingerprints, not values.
*   **What looks like a credential is blanked before code is indexed** for search: every match of a rule, every
    random-looking value from 20 characters on, and every literal assigned to a name such as `password` (in program
    code only quoted ones, since the others are expressions; in prose the first word after the name). Assignments are
    recognised in the usual notations of the supported languages, of settings files, command lines and XML. A short password
    written in another way can stay in the index, which lies on your disk like the file itself. `.env`, key files and
    files such as `.npmrc` are never read into the index.
*   **Folders you have not trusted** in VS Code are scanned for credentials, but nothing in them is run: no
    git command and no search index until you trust the folder.

Anything that breaks one of these is a vulnerability, and so is a file in a scanned repository that makes
Aegis run a command, write outside the folder or hang.

## What it does not protect you from

*   **It can miss a credential.** [The results](docs/results) say how often. Revoke a leaked key; removing it from
    the code is not enough.
*   **A fingerprint of a weak password can be guessed** by someone who has the baseline file
    ([ADR-0009](docs/adr/0009-baseline-fingerprints.md)).
*   **A pull request can allow its own secret** with a comment, the baseline or the allowlist. That is visible in
    the diff. Require an owner's review for `.aegis-baseline.json` and `.aegis/` if that matters to you.
*   **The command line runs git in the folder you point it at.** It switches off the repository settings that
    start programs, but only use it on repositories you would also run git in.

## Check a release

Packages are built by GitHub Actions from a tag and carry a build attestation:

```bash
gh attestation verify aegis-linux-x64-1.0.2.vsix --repo anonymousz77/aegis
```

[docs/DESIGN.md](docs/DESIGN.md) holds the threat model.

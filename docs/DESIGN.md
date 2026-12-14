# Aegis — System Design

*   **Author:** anonymousz77
*   **Status:** Approved (living document; updated with each release)
*   **Date:** 2026-12-11
*   **Scope:** VS Code extension, `aegis` CLI + GitHub Action, stage-2 ML pipeline (`ml/`), website + in-browser demo (`site/`)

---

## Overview

Aegis is a VS Code extension and CLI that does two jobs entirely on the developer's machine:

1.  **Secret detection.** It finds credentials (API keys, tokens, private keys, connection strings) in
    source files before they are committed. Detection runs in two stages. Stage 1 matches the formats of
    12 kinds of credentials from AWS, GitHub, Slack, Stripe and Google, plus JSON Web Tokens, private keys and
    passwords in URLs. A match of a format is always reported. Stage 1 also proposes every other value that could
    be a credential. Stage 2, a small model of gradient-boosted trees, decides about the proposed values:
    most hashes, UUIDs and lockfile integrity strings stay quiet, and most credentials of
    providers without a rule are still found.
2.  **Semantic code search.** It indexes the workspace into function- and class-sized chunks, embeds
    them with a small model on the device (all-MiniLM-L6-v2, 23 MB, below "MiniLM"), and answers natural-language queries with hybrid lexical
    (BM25) + vector retrieval. Reciprocal rank fusion (RRF) merges the two lists.

Abbreviations used below: **ORT** is ONNX Runtime, which runs both models. **HNSW** is the graph that finds
similar vectors quickly. **MRR@10** rates a search by the position of the right answer among the first ten.
**CSP** is the content security policy of a web page. **SARIF** is the report format of GitHub code scanning.
**τ** is the probability from which the model's verdict is reported, and **τ_high** the one for high severity.

The product promise is that **no source code, snippet, or code-derived payload leaves the machine.**
Code and tests enforce that promise. The extension makes one kind of connection, by default only after asking: a download of
pinned model files whose SHA-256 hashes are committed in a manifest. The GitHub Action runs on GitHub, not on the developer's machine, and uploads
its report to GitHub code scanning: paths, line numbers and masked previews.

## The Problem

Secret scanners in the editor face three problems at once:

*   **False positives.** Entropy-based detection flags every SHA, UUID, `sha512-…` integrity string and
    base64 asset. Developers learn to ignore the warnings, and then they ignore the real ones too.
*   **Novel formats.** Rule-based scanners only know providers someone wrote a regex for. A token from a
    new SaaS vendor is invisible until a rule ships.
*   **Trust.** Cloud-backed scanners and AI code-search tools upload code. Many teams cannot use them.

Code search inside an editor has a matching trust problem: embedding-based search usually means a
hosted embedding API.

Aegis solves both on-device, measures its accuracy and speed, and publishes the misses with the hits.
Every release file carries a signed attestation that names the commit and the workflow that built it.

## Goals

Each goal has a pass mark. The measurements are in [`docs/results/`](./results/); a goal that was
missed says so.

| # | Goal | Pass mark | Result |
|---|------|-----------|--------|
| G1 | Warnings worth reading | On open-source repositories the model has never seen, the model raises an alarm in at most 5 of 1,000 clean files (files without a credential), a high-severity alarm in at most 1 of 1,000, and at least 95% of the generated credentials found that were put into other files | **Met**: 3.95 and 0.92 files, 99.1% found ([stage 2](./results/stage2/README.md)) |
| G2 | Credentials of unknown providers | Each family of providers, such as payment or cloud services, is left out of training in turn and then searched for. At least 90% are found on average, and the result of every family is published | **Missed**: 86% on average, 33% for passwords and other generic ones ([stage 2](./results/stage2/README.md)) |
| G3 | Comparison with other scanners | Aegis, gitleaks, TruffleHog and detect-secrets on the same files, with every finding committed as file, line and rule. No pass mark: a measurement | [benchmark](./results/benchmark/README.md) |
| G4 | Useful semantic search | Both searches together beat each one alone, in every language of CodeSearchNet (MRR@10) | **Met**: [search](./results/search/README.md) |
| G5 | Fast and small | Every [performance budget](#performance-budgets) | **One missed**, the first index |
| G6 | No connection | Scanning, indexing, searching and the CLI open none; the downloader reaches only the addresses in the manifest and refuses a file with another hash | **Met**: tests on every pull request |
| G7 | Fits the daily work | Quick fixes, baseline, scans of the workspace and the git history, pre-commit hook, CLI with SARIF, GitHub Action | **Met** |
| G8 | Every desktop platform | One package each for Windows x64, macOS arm64 and x64, Linux x64 and arm64, installed into VS Code and tested on its own kind of machine | **Met**: tests on every pull request |
| G9 | A demo that keeps pasted code in the page | Once the detector is loaded, the browser blocks every load and connection of the page, shown by a test | website tests |

## Non-Goals

*   **Live verification of secrets.** Aegis never calls a provider API to check whether a key works.
    That would send the secret over the network. TruffleHog is benchmarked with `--no-verification`
    for the same reason.
*   **Server-side or team features.** No accounts, no telemetry, no dashboard.
*   **Remote or virtual workspaces.** Only `file:` URIs are scanned and indexed.
*   **Replacing a full SAST tool.** Aegis finds secrets and searches code; it does not find injection
    bugs or vulnerable dependencies.
*   **GPU inference.** All inference is CPU (native ONNX Runtime or WASM). Models are sized for that.
*   **Rewriting git history.** The history scan reports leaked secrets; remediation (rotation,
    `git filter-repo`) is documented, not automated.

## Open Questions

*   **A better embedding model than MiniLM.** MiniLM was measured on CodeSearchNet
    (`docs/results/search/README.md`). Whether a code-specific model is worth its size is open.

---

## Critical User Journeys (CUJs)

### CUJ 1: A developer pastes a key into a file

*   **Given** Aegis is installed and a workspace is open.
*   **When** the developer types or pastes `const stripeKey = "sk_live_…"` and saves.
*   **Then** within 50 ms (p95) an Error diagnostic appears on the token with the vendor and the stage-2
    confidence; hovering shows a masked preview and the signals that fired; the lightbulb offers *Move to
    environment variable*, *Add to baseline* and *Allow here*. Nothing leaves the machine.

### CUJ 2: A credential from a provider Aegis has no rule for

*   **Given** a token like `acme_live_9fJ2…` (unknown vendor) assigned to `ACME_TOKEN`.
*   **When** the file is scanned.
*   **Then** stage-1 proposes it as a candidate (shape and the name it is assigned to), stage-2 scores it above the
    calibrated threshold, and it is reported as "Credential of an unknown vendor" with its probability.

### CUJ 3: A lockfile full of hashes

*   **Given** `package-lock.json` with thousands of `sha512-…` integrity strings.
*   **When** it is opened or a workspace scan runs.
*   **Then** stage-2 keeps the integrity hashes quiet. A model decides, so a rare one can slip through; the
    results count them.

### CUJ 4: Natural-language code search

*   **Given** a repository of 7,000 files (about 100,000 chunks).
*   **When** the developer runs *Aegis: Semantic Search* and types "retry an HTTP request with
    exponential backoff".
*   **Then** the webview lists ranked functions with file, line range and a highlighted preview in
    under 150 ms (p95, warm index); ↑/↓/Enter/Esc work without a mouse; Enter opens the file at its first line.

### CUJ 5: Scanning history before open-sourcing a repo

*   **Given** a repository with 5 years of history, with the branch to be published checked out.
*   **When** the developer runs *Aegis: Scan Git History for Secrets*.
*   **Then** a cancellable progress notification shows commits processed, and the output channel lists
    each finding with its commit, file and line.

### CUJ 6: CI gate with GitHub code scanning

*   **Given** the workflow uses `anonymousz77/aegis@v1.0.2`. The version of the action is also the version of
    the scanner.
*   **When** a pull request adds a secret.
*   **Then** the action writes SARIF 2.1.0, uploads it with `github/codeql-action/upload-sarif`, the
    alert appears on the PR diff, and the job fails if findings reach `fail-on` severity.

### CUJ 7: Trying Aegis in the browser

*   **Given** a visitor on the website's demo page.
*   **When** they paste code and press *Scan*.
*   **Then** stage-1 and the real stage-2 ONNX model run in the page via onnxruntime-web. The browser
    has blocked every load and connection of the page since before it read the text, including those of
    the site itself. A navigation is not covered; see [Website and demo](#website-and-demo-site).

---

## Architecture

### System context and boundaries

```text
 ┌──────────────────────────────── developer machine ─────────────────────────────────┐
 │                                                                                    │
 │  Extension host (Node in VS Code)                                                  │
 │    extension/   diagnostics, quick fixes, commands, scans, search page             │
 │       │  ├─▶ core/        detection: rules, features, decision (pure TypeScript)   │
 │       │  ├─▶ runtime/     ONNX Runtime with the stage-2 model                      │
 │       │  ├─▶ cli/         git, history, hook and scan code shared with the CLI     │
 │       │  └─▶ net/downloader ─▶ net/guard ──(HTTPS, addresses in the manifest)──────┼─▶ huggingface.co
 │       │                                                                            │   (once)
 │       │ messages                                                                   │
 │       ▼                                                                            │
 │  Search worker, one per workspace folder                                           │
 │    search/  files ─▶ tree-sitter chunks ─▶ HNSW + BM25 ─▶ index on disk            │
 │       │                                      (storageUri/search/<folder hash>/)    │
 │       ▼ messages                                                                   │
 │  Embedding workers: tokenizer + MiniLM in ONNX Runtime                             │
 │                                                                                    │
 │  aegis CLI (Node): core/ + stage-2 in WebAssembly ─▶ text, JSON or SARIF           │
 │  git: a child process of the extension, the search worker and the CLI; read-only   │
 └────────────────────────────────────────────────────────────────────────────────────┘

 Browser demo (site/): core/ + stage-2 in WebAssembly; the page has no connections.
 ml/ (Python, for developers only): open-source files + generated credentials
     ─▶ features from core/ through Node ─▶ trees ─▶ ONNX model ─▶ evaluation
```

**Boundaries.** A test of the built bundles enforces the first row, ESLint the second (and the first for
everything outside `src/net/`); the others are conventions.

| Module | Rule | Why |
|---|---|---|
| everything except `src/net/guard.ts` | no network API | One place to check. The test fails the build if any other bundled module names one. |
| `src/core/**` | imports nothing from the host: no `vscode`, files or processes | It runs unchanged in the extension, the CLI, the browser demo and the feature extractor of the ML pipeline. |
| `src/cli/**` | no `vscode` | The CLI runs anywhere. The extension and the indexer use its git, history, hook and scan modules. |
| `src/search/**`, `src/workers/**`, `src/runtime/**` | no `vscode` | They run in worker threads and in the benchmarks. |
| `src/webview/**` | browser code; types from `src/extension/search/protocol.ts` | It runs in the sandboxed search page. |

Git is the one part that no guard in this process can watch. It gets an environment that refuses every
transport (`GIT_ALLOW_PROTOCOL=none`, `GIT_NO_LAZY_FETCH=1`), so a scan of a partial clone does not fetch.

### Secret detection pipeline

```text
 text, filePath
   │
   ▼
 stage-1  ──────────────────────────────────────────────────────────────────────────────┐
   rules (gitleaks/detect-secrets-derived regexes, vendor-specific)    → RuleHit[]       │
   candidate extractor (quoted strings, assignment RHS, URL creds,      → Candidate[]    │
     key: value, header values; len ≥ 16 or password-like; not in vendor-rule span)      │
   context signals (identifier hint, test path, comment, known examples, placeholders)   │
   ▼                                                                                     │
 features (core/secrets/features.ts, schema v8, 79 floats, provider-agnostic)            │
   ▼                                                                                     │
 stage-2 scorer (trees in ONNX Runtime: native in the extension, WebAssembly in the      │
                 CLI, on the website and on Intel Macs)                                  │
   p = calibrate(model(features))                                                        │
   ▼                                                                                     │
 decision                                                                                │
   RuleHit         → always reported; p shown as confidence; severity from rule+context ◀┘
   URL password    → the rule only points at it; reported iff p ≥ τ, like a candidate
   Candidate       → reported iff p ≥ τ (calibrated threshold); severity: p ≥ τ_high → high, else medium
   suppression     → baseline fingerprints, inline `aegis-allow`, allowlist file
   ▼
 Finding { ruleId|null, vendor, severity, span, maskedPreview, probability, signals[], fingerprint }
```

*   **Severities** are high, medium and low. The editor shows high as an error and medium as a warning. It
    hides low unless `aegis.secretsSeverityThreshold` is set to `low`. A rule brings its own severity, and a
    test file or a name like `exampleKey` lowers it. A vendor's format that is high by itself never falls below medium this
    way, so the editor always shows it. Low, and so hidden, are the published example keys of a vendor,
    JSON Web Tokens and Stripe test keys in a test or with such a name, and with the model switched off also
    random hexadecimal strings and random-looking values in tests.
*   **What blocks.** The CLI, the pre-commit hook and the GitHub Action fail from medium on, because high
    alone holds only 78% of the credentials. `--fail-on high`, or `fail-on: high` in the Action, stops only on what is most
    certain.
*   **Without the model** there are two cases. If the user switches it off (`aegis.stage2.enabled`,
    `--no-stage2`), the *entropy gate* decides about the values no rule knows: from 20 characters on,
    it reports what looks random, as medium at most. On open-source code it raises far more false alarms
    than the model. If the model should be there and cannot be used, or the file is larger than 1 MiB,
    only the rules count. In both cases a password in a URL is reported, but a placeholder only as low, or not at all with the rules
    only.
*   **Why rule hits are not filtered by stage-2.** Vendor rules are precise (prefix + exact length +
    charset, sometimes checksums). Letting a learned model suppress a `ghp_…` token would trade a
    rare false positive for a possible missed leak. Stage 2 only annotates them with a
    probability; a very low one adds a signal for the reader and changes nothing else. The one exception is a password inside a URL, which
    has no format a rule could check. Rationale in ADR-0001.
*   **Every step is linear in the size of the file.** A scanned repository may be hostile, so patterns
    are bounded and line features look at 400 characters on each side of a token.
    `test/core/hostileInput.test.ts` feeds 1 MB of awkward texts to every step.
*   **Why stage-2 sees broad candidates, not only entropy hits.** The entropy gate alone drops short or
    low-entropy credentials (e.g. 24-char passwords). Stage-2 is the precision filter, so stage-1 can
    afford to be generous. Candidate count is bounded (≤ 2,000 per file) to bound latency.
*   **Features do not name a provider.** None of them says "starts with `ghp_`" or "matched rule X";
    they describe the shape of the value and the code around it. This did not raise the share of
    credentials found from unseen providers: variants with and without provider names came out alike.
    They are left out because the vendor rules already cover what a name could tell, and because a model
    without names cannot come to depend on them. ADR-0002/0003.
*   **Single feature implementation.** Features are implemented once, in TypeScript
    (`src/core/secrets/features.ts`). The Python pipeline computes features by streaming JSONL
    through `node out/ml/featurize.cjs`, so training and serving cannot drift. A parity test reads
    generated files, whose secrets are stored in pieces so that no scanner takes them for real ones, and compares
    candidates, feature vectors and probabilities with the ones written at training time. ADR-0002.

### Stage-2 ML pipeline (`ml/`)

```text
 ml/aegis_ml/
   generators/         70 credential formats in 9 provider families (real checksums where the format
                       has one) and a generator of formats that no provider uses
   mine/               shallow clones of pinned commits of open-source repositories (MIT, Apache-2.0,
                       BSD, ISC, 0BSD or Unlicense according to GitHub); candidates from the shipped extractor
   inject.py           puts generated credentials into real files and into templates
   build_positives.py  the same for the whole dataset; the value is assigned to a name like
                       `api_key`, to a neutral one such as `value`, or to none
   dataset.py          splits by repository: none is in two of training, validation and test
   models.py           scikit-learn and LightGBM trees, isotonic calibration, and the thresholds. τ is
                       the lowest one at which at most 5 of 1,000 clean files raise an alarm, in 90% of
                       random sets of 15 validation repositories; τ_high is the same for 1 of 1,000
   evaluate.py         validation; with --final the test repositories, once per version of the model
   export.py           ONNX model, metadata and the fixtures of the parity test
   bench.py            comparison with other scanners: files, tool runners, matcher, table
   char_transformer.py a small transformer on characters, measured and not shipped (ADR-0003)
   codesearch.py       questions and functions for the evaluation of semantic search
```

**Data policy.** Generated secrets are never committed in one piece. They match GitHub push-protection patterns
and would make the repository look like a leak. Every dataset is regenerated from code + seeds
(`make -C ml data`). Committed artifacts: generator code, the OSS manifest (repo, commit, license,
SPDX), mined-negative *counts by type*, parity fixtures (generated files whose credentials are cut into pieces of at most 6 characters),
the ONNX model, metrics JSON, PR-curve CSV/PNG, and the findings of every scanner reduced to file, line and rule. ADR-0012.

### Semantic search

```text
 git file list + FileSystemWatcher (ignore rules, exclude globs, ≤ 1 MB, text only; no files made for credentials)
   │  content hash (SHA-1 of bytes) vs manifest → changed / added / deleted files
   ▼
 what a vendor rule or the entropy gate reports is blanked, and so is a literal assigned to a name
   such as `password` (in prose its first word); line numbers stay the same
   ▼
 chunker (web-tree-sitter WASM, grammars from @vscode/tree-sitter-wasm)
   TS/TSX/JS, Python, Go, Java, Rust, C#, C/C++, Ruby, PHP, Bash → function / method / class chunks
   other text → windows of at most 60 lines (10 shared with the next) and 6,000 characters
   ▼
 embed pool (N = min(4, cores-1) worker_threads; shared between the folders; tokenizer + ORT session per worker;
   one model run per chunk, for its first 128 tokens; vectors L2-normalised Float32[384])
   ▼
 index (in memory + persisted under context.storageUri/search/<folder hash>/)
   HNSW (pure TS, M=16, efConstruction=120, efSearch=64, cosine) with tombstones + compaction
   BM25 (k1=1.2, b=0.75; over the whole chunk; camelCase and snake_case split, lowercased)
   chunk table (path, range, symbol, kind)
   ▼
 query: embed(query) → HNSW top-50 (cosine ≥ 0.3) ; BM25 top-50 → weighted RRF (k = 5) → top-20 → webview
```

The file watcher runs in the extension host, and the embedding workers are threads of their own. Everything else
above runs in one search worker per workspace folder (ADR-0013). The host sends requests and publishes state. Nothing is loaded or indexed until the search view is opened or
the command runs for the first time.

The files that were changed last are indexed first. They can be searched within seconds, long before a
large workspace is complete. When the index is full, the first build leaves out the files nobody touched for
longest; later, a new file or one that has grown is left out until there is room.

Every save writes new files under a new number, then the index manifest, which names that number. Each file is
written to a temporary name, flushed to the disk and renamed, and the old files are removed last. So a crash leaves
either the old or the new index, never a mix. Index format version mismatch → rebuild. A long build is
saved every 2 minutes and at its end. Single changes are saved together within 5 minutes and when search
closes, because writing a large index means 250 MB; after a crash the next start reads those files again.

Changes come from the file watcher, which may report only the folder that was renamed or deleted; the
update then covers everything in it. A changed `.gitignore`, or more changes than fit on a command
line, makes it compare the whole folder by time and size. In a folder without a repository, git is
asked in every repository inside it, so ignored files stay out there too.

Removed chunks stay in the graph as tombstones. When they are more than a fifth of it, the graph is
built again in slices of 20 ms, between which questions are answered.

The view is a sandboxed webview in the Aegis sidebar. It gets results by message and can only ask the
host to open the n-th result of its last answer, never a path of its own.

ADR-0005 (pure-TS HNSW vs native), ADR-0006 (RRF), ADR-0007 (tree-sitter WASM), ADR-0013 (embed pool).

### Privacy: egress guard and pinned downloads

*   `src/net/manifest.json` lists every downloadable file: URL (pinned to a commit SHA), size, SHA-256.
*   `src/net/downloader.ts` downloads to `<file>.part`, resumes with `Range: bytes=<n>-` (validated by
    `206` + `Content-Range`), hashes while streaming, `fsync`s, verifies size + SHA-256, then
    atomically renames. Mismatch → delete `.part`, surface an error, never load the file.
*   `src/net/guard.ts` is the only module that may open a connection. It allows `GET` to exact
    manifest URLs (and HTTPS redirects to hosts ending in one of the manifest's
    `allowedRedirectHostSuffixes`), and nothing else. The user is asked before the download starts
    (`aegis.search.askBeforeDownload`, on by default). That setting only concerns the question: the
    guard stays as strict when it is off.
*   *Aegis: Install Search Model from Folder…* installs the same files from a disk, for computers
    without internet access. They pass the same SHA-256 check, and nothing is replaced unless every
    file passes. Each GitHub release carries them as `aegis-search-model.tgz`.
*   Tests prove the guarantee in three ways: a **static** test scans the built bundles and fails if any
    module other than the guard references `http`, `https`, `net`, `tls`, `dgram`, `dns`, `fetch`,
    `WebSocket` or `XMLHttpRequest`; a **runtime** test runs scan / index / search / CLI under a
    harness that patches `net.Socket.prototype.connect`, `dns.lookup`, `tls.connect` and
    `globalThis.fetch` and asserts zero calls; CI also traces the system calls of the real ONNX Runtime (see
    below); **downloader and guard** tests check resume, hash
    mismatch, redirects to unlisted hosts and addresses outside the manifest with a simulated server, and a
    resumed download from a local HTTPS server.
*   **The telemetry of ONNX Runtime is switched off.** Microsoft's native builds report usage over HTTPS by
    default. `src/runtime/quietOrt.ts` sets `ORT_DISABLE_TELEMETRY` before the library can load, and a worker in
    which it is missing uses the WebAssembly build, which has none. CI runs the library under `strace`, once as it
    comes, which must show attempts to connect, and once the way Aegis loads it, which must show none. The
    CLI and the website only use WebAssembly.
*   The command *Aegis: Verify Offline Mode* reports the guard's counters (allowed / blocked attempts
    of Aegis's own code since activation) and the state of the search model.

ADR-0008.

### Developer workflow

*   **Quick-fixes** (`CodeActionProvider`, kind `quickfix`):
    *   *Move to environment variable*: replaces the literal with the language's env access
        (`process.env.NAME`, `os.environ["NAME"]`, `os.Getenv("NAME")`, `System.getenv("NAME")`,
        `ENV["NAME"]`, `std::env::var("NAME")`, `Environment.GetEnvironmentVariable("NAME")`,
        `getenv('NAME')`), appends `NAME=<value>` to the workspace `.env` (created with mode 0600 where
        the OS supports it), and adds `.env` to `.gitignore` if missing. `NAME` is derived from the
        identifier (`stripeKey` → `STRIPE_KEY`) and made unique.
    *   *Add to baseline*, *Allow here* (`// aegis-allow` comment in the language's comment syntax),
        *Allow everywhere* (`.aegis/allowlist.json` fingerprint).
*   **Baseline** (`.aegis-baseline.json`, committed by teams): `{version, createdAt, salt, findings:
    [{fingerprint, ruleId, file, line}]}`. `fingerprint = HMAC-SHA256(salt, ruleId + ":" + secret)`,
    with the rule ID `generic` for values no rule knows;
    the raw secret is never stored. Findings whose fingerprint is in the baseline are suppressed;
    line numbers are informational only, so edits above a baselined secret do not resurface it.
    ADR-0009. An entry made with `generic` also covers the same value once a later release has a rule for it.
    Both files apply to the whole repository. The allowlist has the same format and its own salt. Which one to use: the comment for one
    line, the allowlist for a value that is meant to be public, the baseline for everything that was
    there when a team starts with Aegis.
*   **Workspace scan**: `withProgress` (cancellable), files processed in batches of 50 with
    `setImmediate` yields so the extension host stays responsive; results go to the Problems panel.
*   **Git-history scan**: `git log -p --no-color --no-ext-diff --unified=0 --format=…` streamed through
    a parser; every commit reachable from `HEAD`, and for a merge what it changed against its first parent. Only
    added lines are scanned; progress = commits processed / `git rev-list --count`;
    cancellation kills the child process and drops the findings so far. Results go to the output
    channel *Aegis History*.
*   **Pre-commit hook**: *Aegis: Install Pre-commit Hook* / `aegis hook install` writes
    `.git/hooks/pre-commit` (or chains into an existing hook / husky / `core.hooksPath`) running
    `aegis scan --staged --fail-on medium`. A `.pre-commit-hooks.yaml` is provided for the pre-commit
    framework. The hook, the CLI and the action all stop at medium severity: at high severity the model
    reports only 78% of the test credentials, at medium 99%.
*   **CLI** (`aegis-secretscan` on npm, binary `aegis`): scans paths, staged changes or the history,
    and manages the baseline and the hook. [`cli/README.md`](../cli/README.md) lists the options.
    SARIF 2.1.0 with `partialFingerprints`, and one rule per severity, because GitHub reads an alert's
    severity from its rule.
*   **GitHub Action** (`action.yml`, composite): downloads the CLI of its own version from the GitHub
    release, verifies its attestation, runs it, uploads the SARIF report via
    `github/codeql-action/upload-sarif`, and fails per `fail-on`. The upload needs the permission
    `security-events: write` and code scanning, which is free for public repositories. Elsewhere
    `upload-sarif: false` leaves the report in its file, and the log shows a summary line.

### Website and demo (`site/`)

*   Astro static site (start page with the demo, docs), deployed to Vercel from `site/`.
*   The demo bundles `core` stage-1 + features and onnxruntime-web; the WASM binary and the stage-2
    model are delivered as same-origin **script modules** (bytes inlined as base64) and handed to ORT
    via `env.wasm.wasmBinary`, `numThreads = 1`, `proxy = false`, so ORT never calls `fetch`.
*   Response headers (`site/vercel.json`): one policy for every page, `default-src 'none'` with
    `connect-src 'none'; worker-src 'none'; form-action 'none'`; scripts, styles, fonts and pictures
    come from the site itself.
*   Once the detector is loaded, and before *Scan* is enabled, the demo adds a second policy to its page:
    `default-src 'none'; script-src 'wasm-unsafe-eval'`. Policies only add up, so from then on the
    browser refuses the site's own pictures, scripts and styles too, and pasted text cannot leave in the
    address of one. What no policy covers is a navigation: the page contains no code that starts one,
    and the links on it are fixed.
*   A Playwright test asserts that the demo works, that it makes no request while scanning, and that a
    `fetch` and a picture, to another origin and to the site itself, are each blocked with a
    `securitypolicyviolation` event. ADR-0010.

---

## Performance budgets

Results are committed under `docs/results/perf/` with the description of the machine. Activation and
the stage-1 perf test run on every pull request; the benchmarks run in their own workflows, on a pull
request that changes what they measure and on demand.

| Budget | Target | Result | Measured by |
|---|---|---|---|
| Extension activation | < 200 ms (activate() wall time) | 2 to 13 ms | the installed package in a real VS Code, `test/e2e/suite.cjs` |
| Scan on save (300 to 500 lines, stage-1 + stage-2) | p95 < 50 ms | 3.9 to 11.5 ms | `src/tools/scanBench.ts` on microsoft/vscode |
| Stage-1 only, 300 to 500 lines | p95 < 25 ms | 0.6 to 1.0 ms | `src/tools/scanBench.ts` |
| Stage-2 inference | p95 < 1 ms per batch of 64 candidates (native) | 0.5 to 0.6 ms | `src/tools/scanBench.ts` |
| Indexing throughput | ≤ 5 min per 10k files on a machine with 4 threads (three embedding workers and the index) | **Missed: 8 to 12 min**, depending on the processor (see below) | `src/tools/searchBench.ts repo` on a pinned OSS repo |
| Both searches (warm, 100k random chunks, without embedding the question) | p95 < 150 ms | 107 to 129 ms | `src/tools/searchBench.ts scale` |
| Memory of the index | ≤ 500 MB at 100k chunks, about 7,000 files | 417 MB | `src/tools/searchBench.ts scale` (`process.memoryUsage`) |
| Workspace scan | ≥ 1,000 files/s with stage 1. With stage 2 there is no target | 3,190 to 4,966 files/s, with stage 2 231 to 569 | `src/tools/scanBench.ts`, one thread |
| VSIX size | ≤ 60 MB per platform | 6 to 25 MB | `scripts/package-vsix.mjs` stops the build |

The scan figures are in [`scan.json`](./results/perf/scan.json) (a fast processor) and
[`scan-epyc-7763.json`](./results/perf/scan-epyc-7763.json) (a slow one), both GitHub runners with four threads. The
test on every pull request allows ten times the stage-1 budget, because shared runners are noisy.

**The indexing budget is missed.** A pinned repository of 7,330 files gives 105,036 chunks, 14 per file,
and 200 to 290 chunks per second are embedded on the four threads of a GitHub runner. That is 8 to 12
minutes per 10,000 files. It happens once, in the background, newest files first: files that are done
can be searched meanwhile, and later only changed files are embedded again. Numbers:
`docs/results/search/README.md`.

**What a large workspace costs.** An index takes about 4 KB of memory per chunk. The limit
`aegis.search.maxChunks` counts for each workspace folder and is 100,000 by default, about
7,000 files of ordinary size. The budgets hold up to there. The setting can be raised to 200,000, at this price:

| Chunks of random text | Question, p95 | Memory | On disk | Opening |
|---:|---:|---:|---:|---:|
| 100,000 | 129 ms | 417 MB | 259 MB | 0.9 s |
| 150,000 | 213 ms | 605 MB | 387 MB | 1.4 s |
| 200,000 | 290 ms | 767 MB | 516 MB | 2.0 s |

Nearly all of the time is the keyword part, which random text makes slow: every word is common. In the pinned
repository, with a similar number of chunks, a question takes 20 ms. While the first index is built, every embedding worker also holds a copy of
the model: the whole process takes about 1.3 GB with three workers.

**Keeping activation under 200 ms.** `activate()` only registers providers and commands. Heavy
modules (ONNX Runtime, tree-sitter, the index) load lazily on first use through dynamic `require`.
The activation event is `onStartupFinished`.

## Failure modes

| Failure | Detection | Behaviour |
|---|---|---|
| Embedding model missing / hash mismatch | downloader verification | The search page offers the download again, or a folder to install from; secret detection unaffected. |
| Download interrupted | `.part` file present | Next attempt resumes with `Range`; server ignoring `Range` (200) → restart from 0. |
| Stage-2 model damaged, or no runtime can run it | SHA-256; a probe row for each runtime | Editor: vendor rules only, the status bar warns and gives the reason. CLI: exit code 2, unless `--no-stage2` is given. Neither switches to the entropy gate (ADR-0001). |
| Native ORT missing or failing | loading, the session or the probe row throws | WASM backend (onnxruntime-web in Node) is used; slower but correct. darwin-x64 always uses it. |
| Embedding worker crashes or runs out of memory | `error`/`exit` event | The pool starts a new one and tries the texts once more; after more than 12 crashes without any result it stops. A file whose texts stop two workers is left out, and the log names it. |
| Search worker crashes | `error`/`exit` event | The search page says so, and the next start continues from the index saved last. A crash inside native code of ONNX Runtime can take the extension host down; VS Code restarts it. |
| Index damaged / version mismatch | sizes, ranges and version are checked on opening | Discard and rebuild in the background. |
| Huge workspace | chunk count reaches `maxChunks` | The first build leaves out the files changed longest ago, and a file changed later takes the place of the oldest ones; the search page says so and names the setting. |
| Files > 1 MiB | size | Vendor rules only (a few ms per MB); over 16 MiB not read. The summary, JSON and SARIF state how many. |
| Binary files | NUL-byte sniff | Skipped and counted. |
| More than 2,000 candidates in a file | extractor | Those behind a credential name are scored first; the number left out is stated. |
| Aegis CLI missing when the pre-commit hook runs | `command -v` | The hook says so and lets the commit pass. A clone without Aegis must stay usable, so the gate that counts is the one in CI. |
| Shallow clone | `git rev-parse --is-shallow-repository` | The history scan says that older commits were not scanned. |
| Git not installed / not a repo | spawn error / exit code | History scan and hook commands show an actionable error. |
| Pathological regex input | per-file candidate cap + size limits | Bounded work; regexes are reviewed for catastrophic backtracking (no nested quantifiers). |
| Damaged or malicious `.aegis-baseline.json` | every field is checked | Editor: ignored, with a warning. CLI, hook and Action: exit code 2. |

## Threat model (STRIDE, focused on the privacy promise)

Assets: source code, secrets found in it, the user's trust that nothing leaves the machine.

| Threat | Vector | Mitigation |
|---|---|---|
| **Information disclosure — code exfiltration** | A future change or dependency opens a socket | Guard is the only network module; static bundle scan + runtime socket test in CI; dependencies audited; the one download is asked for first. |
| **Information disclosure — secrets in logs** | Findings printed in output channel / SARIF / telemetry | Only masked previews (`ab••••yz`) are shown or written, and eight dots for values under 16 characters. Reports leave out the fingerprint of such a value, unless a baseline supplies a random salt. No telemetry. A test greps all output for the raw token. |
| **Information disclosure — secrets in baseline** | Baseline committed to a public repo | HMAC-SHA256 fingerprints with a per-baseline random salt; raw values never written. Low-entropy passwords could still be brute-forced from a fingerprint; documented in ADR-0009. |
| **Tampering — model supply chain** | Swapped model file on the CDN | SHA-256 pinned in a committed manifest; URLs pinned to commit SHAs; mismatch → refuse. Redirects may lead to any host under `.hf.co` or `.huggingface.co`, so the hash, not the host, is what counts. |
| **Tampering — release artifacts** | Modified VSIX / npm tarball | Built in GitHub Actions from tags. Each file gets a signed build attestation, and the GitHub Action verifies the CLI's before it runs it. Also npm provenance, SHA-256 checksums and a CycloneDX SBOM. |
| **Elevation — quick-fix writes** | Path traversal in `.env` path | `.env` path resolved inside the workspace folder only; no shell invocation. |
| **Elevation — git invocation** | Crafted file names in history; a repository's own git settings | `execFile` and `spawn` with argument arrays, never a shell string; external diff and text conversion programs are switched off, every transport is refused. |
| **Elevation — opening an untrusted folder** | A repository's git settings (`include.path` can even name a network share) | In a folder that is not trusted in VS Code, Aegis runs no git command and builds no index. The CLI has no such question; SECURITY.md says so. |
| **Tampering — suppressions in a pull request** | The change that adds a secret also adds its `aegis-allow` comment, baseline or allowlist entry | The check passes: Aegis cannot know who may allow what. The suppression is visible in the diff, and the summary counts suppressed findings. Teams should require an owner's review for `.aegis-baseline.json` and `.aegis/` (CODEOWNERS). |
| **Denial of service** | Huge or adversarial files | Size limits, candidate cap, cancellable scans, worker restarts bounded. |
| **Information disclosure — secrets in the search index** | Index files under the editor's storage folder | What a vendor rule or the entropy gate reports, and a literal assigned to a credential name in the usual notations, is blanked before chunking (in prose only the first word after the name). `.env`, key files and files such as `.npmrc` are never read, files are written with mode 0600. |
| **Spoofing — webview** | Script injection via file contents in search results | Webview CSP `default-src 'none'`, nonce scripts, results rendered with `textContent` only. |
| **Information disclosure — demo page leaks pasted code** | Bug or injected script sends text | CSP `connect-src 'none'`, `form-action 'none'`, no third-party scripts; a second policy blocks every load before *Scan* is enabled; enforced by test. A navigation is not covered by any policy. |

## Observability

Aegis has no telemetry by design, so observability is local:

*   **Output channel "Aegis"** with levelled logs (the level is set with VS Code's *Developer: Set Log
    Level*), never containing raw secrets or code.
*   **Status bar** shows the state (ready, indexing n%, or running without the stage-2 model, with the
    reason) and opens *Verify Offline Mode*.
*   ***Aegis: Verify Offline Mode*** reports allowed and blocked connections since activation and the
    state of the search model.
*   **Coverage.** A clean result never hides a file nobody read: the CLI summary, the JSON `stats`,
    the SARIF `invocations` and the editor's notification state how many files were skipped, checked
    with the vendor rules only, left out on purpose (ignored by git, links, other repositories; command line only), or held more values than the model scores. `--verbose` names them.

## Testing strategy

| Layer | Tooling | What it covers |
|---|---|---|
| Unit | Vitest | rules, entropy, features, scorer decision logic, baseline/HMAC, SARIF writer, BM25, HNSW (recall@10 vs brute force ≥ 0.95), RRF, chunker per language, downloader, guard, env-var quick-fix text edits per language, history parser. |
| Property | fast-check | candidate extractor never returns spans outside text; HNSW search returns valid ids; feature vector finite and fixed length; fingerprints, calibration, line positions, chunker. |
| Parity | Vitest + Python | TS features == committed fixtures used for training; ONNX native vs WASM probabilities equal within 1e-6; Python ORT vs Node ORT on the same rows. |
| Contract | Vitest | SARIF validated against the official 2.1.0 JSON schema; worker message protocol. |
| Extension | Vitest with a small `vscode` stand-in | activation, diagnostics, hover, code actions, workspace scan with cancellation, search controller and view, offline verification. |
| Egress | Vitest (Node harness), strace | static bundle scan + runtime socket interception across scan/index/search/CLI; system calls of the native ONNX Runtime. |
| Search view | Playwright in Chromium | the built webview in three themes and three widths: keyboard, contrast, nothing cut off, CSP. |
| E2E (site) | Playwright | demo works; CSP blocks connections and loads; 375/768/1440 without overflow; axe accessibility checks; links of every page. |
| Performance | bench scripts | budgets table; JSON results committed. |
| ML | pytest | generators produce valid formats (checksums), miner license filter, split leakage checks (no repo in two splits), metric functions vs scikit-learn. |
| Release | `@vscode/test-electron`, CI matrix | every platform VSIX installed into VS Code on its native runner (Linux also on 1.85.0): activation time, a finding, the stage-2 model, indexing, a search and a changed file, no blocked connection. |

Coverage thresholds in CI: `src/core/**` and `src/net/**` ≥ 90% lines, overall ≥ 80%.

## Release strategy

*   **Versioning:** SemVer; `CHANGELOG.md` in Keep-a-Changelog format; tags `vX.Y.Z` trigger releases.
*   **Build:** one workflow builds five platform VSIXes (`vsce package --target <t>` on a staging
    directory that contains only that platform's ONNX Runtime binaries), the CLI tarball, the search
    model for computers without internet access, a CycloneDX SBOM, and `SHA256SUMS`. GitHub signs an
    attestation for each file: repository, workflow, tag and commit.
*   **Verify:** each VSIX is installed into a headless VS Code on its native runner (windows-latest,
    ubuntu-latest, ubuntu-24.04-arm, macos-latest arm64, macos x64 image) and smoke-tested.
*   **Publish:** GitHub Release (always); VS Code Marketplace (`vsce publish --packagePath`, needs
    `VSCE_PAT`), Open VSX (`ovsx publish --packagePath`, needs `OVSX_PAT`), npm
    (`npm publish --provenance` of the release's CLI file, needs `NPM_TOKEN`). Each publish job is
    skipped with a clear notice when its credential is absent, so a missing token never blocks the
    others.
*   **Rollback:** Marketplace and Open VSX allow publishing a higher patch version that reverts;
    npm `deprecate` + new patch. GitHub Releases can be marked pre-release.

---

## Alternatives Considered

### Alternative A: Rules + entropy only (no ML)

*   **Pros:** simple, explainable, zero model size.
*   **Cons:** entropy thresholds cannot separate a 40-char hex SHA from a 40-char hex API key; the
    false-positive rate on lockfiles and fixtures is what drives developers to disable scanners.
*   **Reason for rejection:** entropy alone raised an alarm in hundreds of 1,000 clean files ([results](./results/stage2/README.md)).

### Alternative B: A small character transformer as stage 2

*   **Pros:** learns context from raw text; can generalise across formats.
*   **Cons:** slower on a CPU; larger; harder to explain.
*   **Reason for rejection:** measured and lost: no better at finding credentials, more false alarms,
    and more than ten times slower (ADR-0003).

### Alternative C: Remote embedding API for search

*   **Pros:** better embeddings, no local CPU cost.
*   **Cons:** sends code off the machine.
*   **Reason for rejection:** it breaks the core promise.

### Alternative D: Native vector database (LanceDB / sqlite-vec / hnswlib-node)

*   **Pros:** mature and fast; filters and storage included.
*   **Cons:** one more native library for each of five platforms.
*   **Reason for rejection:** an index of one workspace does not need it (ADR-0005).

### Alternative E: Compare a question with every vector

*   **Pros:** exact and trivial, no graph to maintain.
*   **Cons:** 51 ms at 100,000 chunks, where the graph needs about 1 ms.
*   **Reason for rejection:** a close call at the default limit. In the pinned repository it would fit the budget,
    on random text, where the keyword part is slow, it would not. The graph finds 97 to 99% of the same results and
    also serves slower computers (ADR-0005). It costs about 1 ms per chunk while indexing, beside the embedding.

### Alternative F: Adopt all rules of gitleaks

*   **Pros:** more than 200 formats at once, maintained by others.
*   **Cons:** many of them are a provider's name near a random string, the case the model is there for; each has
    to be translated from Go's regular expressions and checked for speed on hostile input.
*   **Reason for rejection:** rules are kept for formats that identify themselves. More can be added
    one by one.

### Alternative G: Two extensions, one for secrets and one for search

*   **Pros:** each is simpler; whoever wants only detection never meets the search model.
*   **Cons:** the guard, the packaging per platform and the release process would exist twice.
*   **Reason for rejection:** search costs nothing until it is opened: no model in the package, no worker, no index.

---

## Non-Functional Requirements

*   **Security & privacy:** see Threat model. No telemetry. Masked previews only.
*   **Compatibility:** VS Code ≥ 1.85 (Electron 25, Node 18.15) and Node ≥ 18.18 for the CLI; bundles target `node18`.
*   **Accessibility:** webview and site meet WCAG 2.2 AA; full keyboard operation; respects
    `prefers-reduced-motion`.
*   **Rollout & rollback:** `aegis.stage2.enabled` and `aegis.search.enabled` switch off the model and search. Detection itself
    has no switch besides disabling the extension.

---

## Verification

*   **Build:** `npm run build`, `npm run package:all`
*   **Unit/property/parity:** `npm test`
*   **Installed package in VS Code:** `npm run package`, then `npm run test:e2e`
*   **Static analysis:** `npm run typecheck`, `npm run lint`
*   **ML:** `uv run --project ml pytest`, `make -C ml all` (regenerates data, trains, evaluates)
*   **Site:** in `site/`: `npm run build`, `npx playwright test`, `npm run lighthouse`

---

## Known limits

*   **The false-alarm goal is about the model.** Strings that match a vendor's format are always reported, also
    example keys in documentation and tests, and are not part of that number. The comparison with other scanners
    counts every report.
*   **The credentials in the training and test data are generated.** The files around them are real. How
    many real leaks Aegis finds is not measured.
*   **Passwords are the weakest spot.** A short password looks like any other word, so the name it is assigned to
    has to give it away.
*   **The published share of found credentials is an average.** Single families of providers are lower; the results
    list each one.
*   **Only the checked-out branch's history is scanned**, and nothing that git ignores.

## Future work

*   Evaluate the trees in TypeScript. Detection would not need ONNX Runtime any more, neither in the editor nor in
    the CLI and the demo; only search would.
*   Int8 vectors in the search index: a quarter of the memory, and a higher limit.
*   Per-language stage-2 context features from tree-sitter (string-literal node kinds) instead of
    regex heuristics.
*   An index file that grows. Today every save writes the whole index.
*   Keywords of all files first, vectors afterwards, so that exact names can be found almost at once.
*   Keep the vectors of functions that did not change when their file does.
*   Score all values of a file that holds more than 2,000 of them, in batches.

---

## Additional Resources

*   ADRs: [`docs/adr/`](./adr/)
*   Results: [`docs/results/`](./results/)
*   gitleaks rules (source of several stage-1 regexes): https://github.com/gitleaks/gitleaks
*   detect-secrets: https://github.com/Yelp/detect-secrets
*   SARIF 2.1.0: https://docs.oasis-open.org/sarif/sarif/v2.1.0/
*   Reciprocal Rank Fusion: Cormack, Clarke & Büttcher, SIGIR 2009
*   HNSW: Malkov & Yashunin, 2016 (arXiv:1603.09320)
*   CodeSearchNet: Husain et al., 2019 (arXiv:1909.09436)

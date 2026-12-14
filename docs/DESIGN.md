# Aegis — System Design

*   **Author:** anonymousz77
*   **Status:** Approved (living document; updated with each milestone)
*   **Date:** 2026-12-11
*   **Scope:** VS Code extension, `aegis` CLI + GitHub Action, stage-2 ML pipeline (`ml/`), website + in-browser demo (`site/`)

---

## Overview

Aegis is a VS Code extension and CLI that does two jobs entirely on the developer's machine:

1.  **Secret detection.** It finds credentials (API keys, tokens, private keys, connection strings) in
    source files before they are committed. Detection runs in two stages: a high-recall stage-1
    (vendor rules + entropy + context signals) proposes candidates, and a stage-2 gradient-boosted
    classifier scores each candidate so that hashes, UUIDs, lockfile integrity strings and fixtures
    stop showing up as warnings, while credentials from providers with no rule are still caught.
2.  **Semantic code search.** It indexes the workspace into function- and class-sized chunks, embeds
    them with a small on-device model, and answers natural-language queries with hybrid lexical
    (BM25) + vector retrieval fused by reciprocal rank fusion (RRF).

The product promise is that **no source code, snippet, or code-derived payload leaves the machine.**
That promise is enforced in code (an egress guard with tests), not only stated. The only network
access the extension may ever make is a one-time download of pinned model files whose SHA-256 hashes
are committed in a manifest.

## The Problem

Secret scanners in the editor face three problems at once:

*   **False positives.** Entropy-based detection flags every SHA, UUID, `sha512-…` integrity string and
    base64 asset. Developers learn to ignore the warnings, and then they ignore the real ones too.
*   **Novel formats.** Rule-based scanners only know providers someone wrote a regex for. A token from a
    new SaaS vendor is invisible until a rule ships. The earlier stage-2 prototype of this project
    showed an *out-of-distribution (OOD) recall gap*: a model trained on known provider families
    recalled far fewer secrets from families it had never seen.
*   **Trust.** Cloud-backed scanners and AI code-search tools upload code. Many teams cannot use them.

Code search inside an editor has a matching trust problem: embedding-based search usually means a
hosted embedding API.

Aegis solves both on-device, measures its accuracy and speed honestly, and ships as a signed,
reproducible release for every major desktop platform.

## Goals

Each goal has a measurable acceptance criterion; the numbers we actually achieved are recorded in
[`docs/results/`](./results/) and the README, never estimated.

| # | Goal | Acceptance criterion |
|---|------|----------------------|
| G1 | Stage-2 precision without losing recall | On the held-out in-distribution test split, stage-1+stage-2 precision at the calibrated threshold is higher than stage-1 alone, with recall within 2 points of stage-1. |
| G2 | Measure and narrow the OOD recall gap | Leave-one-provider-family-out (LOFO) recall reported for every family, before and after the generalisation fixes (provider-agnostic features + procedural format augmentation). |
| G3 | Honest competitor comparison | Precision/recall/F1 for Aegis, gitleaks, TruffleHog (`--no-verification`) and detect-secrets on the same generated corpus, with raw tool outputs committed. |
| G4 | Useful semantic search | MRR@10 and nDCG@10 on a fixed CodeSearchNet subset for BM25-only, vector-only and hybrid (RRF). |
| G5 | Performance budgets met (see [Performance budgets](#performance-budgets)) | Each budget has an automated benchmark; results committed as JSON. |
| G6 | Privacy guarantee enforced | Runtime egress tests show zero outbound connections from scan, index, search and CLI paths; the downloader only contacts manifest URLs and rejects hash mismatches. |
| G7 | Developer workflow | Quick-fixes, baseline, workspace + git-history scans with progress and cancellation, pre-commit hook, CLI with SARIF, GitHub Action for code scanning. |
| G8 | Releasable on every platform | Platform-specific VSIX for win32-x64, darwin-arm64, darwin-x64, linux-x64, linux-arm64, each smoke-tested on a native runner; Marketplace / Open VSX / GitHub Releases / npm workflows ready. |
| G9 | Public site with a demo that cannot leak | Landing + docs + demo on Vercel; the demo page's CSP sets `connect-src 'none'`, verified by an automated browser test. |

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

*   **Marketplace publisher ID.** `package.json` uses `aegis-dev`. The owner must create the publisher
    (or pick another ID); the release workflow reads the ID from `package.json`, so a change is one line.
*   **Embedding model choice beyond MiniLM.** MiniLM was measured on CodeSearchNet
    (`docs/results/search/README.md`). Whether a code-specific model is worth its size is open.

---

## Critical User Journeys (CUJs)

### CUJ 1: A developer pastes a key into a file

*   **Given** Aegis is installed and a workspace is open.
*   **When** the developer types or pastes `const stripeKey = "sk_live_…"` and saves.
*   **Then** within 50 ms (p95) an Error diagnostic appears on the token with the vendor, a masked
    preview, the stage-2 confidence and the signals that fired; the lightbulb offers *Move to
    environment variable*, *Add to baseline* and *Allow here*. Nothing leaves the machine.

### CUJ 2: A credential from a provider Aegis has no rule for

*   **Given** a token like `acme_live_9fJ2…` (unknown vendor) assigned to `ACME_TOKEN`.
*   **When** the file is scanned.
*   **Then** stage-1 proposes it as a candidate (shape + entropy), stage-2 scores it above the
    calibrated threshold, and it is reported as "Credential of an unknown vendor" with its probability.

### CUJ 3: A lockfile full of hashes

*   **Given** `package-lock.json` with thousands of `sha512-…` integrity strings.
*   **When** it is opened or a workspace scan runs.
*   **Then** stage-2 suppresses the integrity hashes; no diagnostics are produced for them.

### CUJ 4: Natural-language code search

*   **Given** a 10k-file repository.
*   **When** the developer runs *Aegis: Semantic Search* and types "retry an HTTP request with
    exponential backoff".
*   **Then** the webview lists ranked functions with file, line range and a highlighted preview in
    under 150 ms (p95, warm index); ↑/↓/Enter/Esc work without a mouse; Enter opens the range.

### CUJ 5: Scanning history before open-sourcing a repo

*   **Given** a repository with 5 years of history.
*   **When** the developer runs *Aegis: Scan Git History*.
*   **Then** a cancellable progress notification shows commits processed; findings list the commit,
    author date, file and line; cancelling stops within one commit.

### CUJ 6: CI gate with GitHub code scanning

*   **Given** the workflow uses `anonymousz77/aegis@v1`.
*   **When** a pull request adds a secret.
*   **Then** the action writes SARIF 2.1.0, uploads it with `github/codeql-action/upload-sarif`, the
    alert appears on the PR diff, and the job fails if findings reach `fail-on` severity.

### CUJ 7: Trying Aegis in the browser

*   **Given** a visitor on the website's demo page.
*   **When** they paste code and press *Scan*.
*   **Then** stage-1 and the real stage-2 ONNX model run in the page via onnxruntime-web; the page's
    CSP forbids every network connection, so the pasted text cannot be sent anywhere, even by a bug.

---

## Technical Plan (Architecture)

### System context and boundaries

```text
                        ┌───────────────────────────── developer machine ─────────────────────────────┐
                        │                                                                              │
 VS Code UI  ◀────────▶ │  Extension host (Node, Electron)                                             │
 (diagnostics, hover,   │  ┌───────────────┐   ┌──────────────────┐   ┌────────────────────────────┐   │
  code actions,         │  │ extension/    │──▶│ core/ (pure TS,  │   │ workers/ (worker_threads)  │   │
  webview, progress)    │  │ VS Code glue  │   │ no vscode, no fs)│   │  embed pool: tokenizer +   │   │
                        │  └──────┬────────┘   │ stage-1, features│   │  onnxruntime (MiniLM int8) │   │
                        │         │            │ stage-2 scorer,  │   └─────────────▲──────────────┘   │
                        │         │            │ sarif, baseline, │                 │                  │
                        │         │            │ bm25, hnsw, rrf  │                 │                  │
                        │         │            └──────────────────┘                 │                  │
                        │         ├──────────▶ net/guard ─▶ downloader ─(HTTPS, manifest URLs only)─────┼──▶ huggingface.co
                        │         ├──────────▶ storage (context.storageUri/index, atomic writes)        │    (one-time, pinned)
                        │         └──────────▶ git (child_process, read-only: log -p, diff --cached)    │
                        │                                                                              │
                        │  aegis CLI (Node) ──▶ core/ + stage-2 (onnxruntime-web WASM) ──▶ text/json/SARIF │
                        └──────────────────────────────────────────────────────────────────────────────┘

 Browser demo (site/): core/ stage-1 + features + stage-2 via onnxruntime-web; CSP connect-src 'none'.
 ml/ (Python, offline, developer-only): generators + OSS miner → features via Node → GBM → ONNX → eval.
```

**Boundary rules (enforced by lint and tests):**

| Module | May import | May not import | Why |
|---|---|---|---|
| `src/core/**` | other `core` modules | `vscode`, `node:fs`, `node:net`, `node:http(s)`, `child_process` | Runs unchanged in the extension, the CLI, the browser demo and the ML feature extractor. |
| `src/extension/**` | `vscode`, `core`, `net`, `workers` (via messages) | `node:http(s)`, `node:net` directly | All network access must go through `src/net/guard.ts`. |
| `src/net/**` | `node:https`, `node:fs` | — | The only module allowed to open sockets. A static test fails the build if any other bundled module references a network API. |
| `src/cli/**` | `core`, `node:fs`, `child_process` (git) | `vscode`, network APIs | CLI is offline by construction. |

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
 stage-2 scorer (GBM ONNX; ORT native in extension, ORT WASM in CLI/web)                 │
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

*   **Why rule hits are not filtered by stage-2.** Vendor rules are precise (prefix + exact length +
    charset, sometimes checksums). Letting a learned model suppress a `ghp_…` token would trade a
    rare false positive for a possible missed leak. Stage-2 instead annotates rule hits with a
    probability and can only *lower* severity by one step when its score is very low and context
    signals agree (test file, example identifier). The one exception is a password inside a URL, which
    has no format a rule could check. Rationale in ADR-0001.
*   **Every step is linear in the size of the file.** A scanned repository may be hostile, so patterns
    are bounded and line features look at 400 characters on each side of a token.
    `test/core/hostileInput.test.ts` feeds 1 MB of awkward texts to every step.
*   **Why stage-2 sees broad candidates, not only entropy hits.** The entropy gate alone drops short or
    low-entropy credentials (e.g. 24-char passwords). Stage-2 is the precision filter, so stage-1 can
    afford to be generous. Candidate count is bounded (≤ 2,000 per file) to bound latency.
*   **Features are provider-agnostic.** No feature encodes a vendor prefix or "matched rule X". The
    original OOD gap came from the model learning vendor identity; LOFO evaluation would hide that
    if the held-out family's rule still fired. Structural signals (prefix *shape*, segment counts,
    charset class, entropy normalised by alphabet size, vowel ratio, bigram naturalness) carry over to
    unseen vendors. ADR-0002/0003.
*   **Single feature implementation.** Features are implemented once, in TypeScript
    (`src/core/secrets/features.ts`). The Python pipeline computes features by streaming JSONL
    through `node out/ml/featurize.cjs`, so training and serving cannot drift. A parity test asserts
    that the committed feature vectors for 200 fixture candidates match byte-for-byte. ADR-0002.

### Stage-2 ML pipeline (`ml/`)

```text
 ml/aegis_ml/
   generators/   provider-format generators (40+ formats in 9 families, real checksums where the
                 format has one, e.g. GitHub CRC32) + procedural "novel vendor" generator
   mine/         shallow-clone pinned commits of permissively licensed OSS repos (MIT/Apache-2.0/
                 BSD/ISC only, license verified via GitHub API + LICENSE file), extract candidates
                 with the same TS extractor, record provenance {repo, commit, path, line, license}
   inject/       place generated secrets into real OSS file context (string literal replacement)
                 and into code templates (12 languages / config formats); identifier mix:
                 60% credential-like, 25% neutral, 15% none
   dataset/      group-aware splits (by repo for negatives, by template+family for positives);
                 LOFO splits per family; deterministic seeds
   train/        HistGradientBoosting (sklearn) baseline + LightGBM; class weights; early stopping
   calibrate/    isotonic on a validation split; τ and τ_high from a false-alarm budget: at most 5 / 1
                 of 1,000 clean files, in 9 of 10 random sets of 15 validation repositories
   export/       skl2onnx/onnxmltools → ONNX (zipmap off), + stage2.meta.json {schema_version,
                 feature_names, threshold, calibration table, sha256, metrics}
   evaluate/     ID + LOFO P/R/F1, PR curves (PNG + CSV), reliability diagram, ablations
   bench.py      competitor benchmark: corpus writer, tool runners, matcher, table
   transformer/  tiny char-level transformer baseline → int8 ONNX; shipped only if it beats GBM
                 on PR-AUC and LOFO recall within the latency budget
```

**Data policy.** Generated secrets are never committed. They match GitHub push-protection patterns
and would make the repository look like a leak. Every dataset is regenerated from code + seeds
(`make -C ml data`). Committed artifacts: generator code, the OSS manifest (repo, commit, license,
SPDX), mined-negative *counts by type*, feature-parity fixtures (feature vectors only, no tokens),
the ONNX model, metrics JSON, PR-curve CSV/PNG, and raw competitor outputs with matched secrets
masked. ADR-0012.

### Semantic search

```text
 git file list + FileSystemWatcher (ignore rules, exclude globs, ≤ 1 MB, text only; no .env or key files)
   │  content hash (SHA-1 of bytes) vs manifest → changed / added / deleted files
   ▼
 credentials blanked with the stage-1 rules, line numbers unchanged
   ▼
 chunker (web-tree-sitter WASM, grammars from @vscode/tree-sitter-wasm)
   TS/TSX/JS, Python, Go, Java, Rust, C#, C/C++, Ruby, PHP, Bash → function / method / class chunks
   other text → windows of at most 60 lines (10 shared with the next) and 6,000 characters
   ▼
 embed pool (N = min(4, cores-1) worker_threads; tokenizer + ORT session per worker;
   one model run per chunk, max 128 tokens; vectors L2-normalised Float32[384])
   ▼
 index (in memory + persisted under context.storageUri/search/<folder hash>/)
   HNSW (pure TS, M=16, efConstruction=120, efSearch=64, cosine) with tombstones + compaction
   BM25 (k1=1.2, b=0.75; identifier-aware tokens: camelCase/snake_case split, lowercased)
   chunk table (path, range, symbol, kind)
   ▼
 query: embed(query) → HNSW top-50 (cosine ≥ 0.3) ; BM25 top-50 → weighted RRF (k = 5) → top-20 → webview
```

Everything above runs in one search worker per workspace folder (ADR-0013); the extension host only
sends requests and publishes state. Nothing is loaded or indexed until the search view is opened or
the command runs for the first time.

Persistence uses write-to-temp + `rename` per file and a manifest written last, so a crash leaves
either the old or the new index, never a mix. Index format version mismatch → rebuild. A full build is
saved at once. Single changes are saved together within 5 minutes and when search closes, because
writing a large index means 250 MB; after a crash the next start reads those files again.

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
    `globalThis.fetch` and asserts zero calls; a **downloader** test serves files from a local HTTPS
    server and checks resume, hash mismatch, redirect-to-unlisted-host and non-manifest URL rejection.
*   The command *Aegis: Verify Offline Mode* reports the guard's counters (allowed / blocked attempts
    since activation) and the manifest state of every model file.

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
    [{fingerprint, ruleId, file, line}]}`. `fingerprint = HMAC-SHA256(salt, ruleId + ":" + secret)`;
    the raw secret is never stored. Findings whose fingerprint is in the baseline are suppressed;
    line numbers are informational only, so edits above a baselined secret do not resurface it.
    ADR-0009.
*   **Workspace scan**: `withProgress` (cancellable), files processed in batches of 50 with
    `setImmediate` yields so the extension host stays responsive; results go to the Problems panel.
*   **Git-history scan**: `git log -p --no-color --no-ext-diff --unified=0 --format=…` streamed through
    a parser; only added lines are scanned; progress = commits processed / `git rev-list --count`;
    cancellation kills the child process. Results go to an *Aegis History* output tree.
*   **Pre-commit hook**: *Aegis: Install Pre-commit Hook* / `aegis hook install` writes
    `.git/hooks/pre-commit` (or chains into an existing hook / husky / `core.hooksPath`) running
    `aegis scan --staged --fail-on high`. A `.pre-commit-hooks.yaml` is provided for the pre-commit
    framework.
*   **CLI** (`aegis-secretscan` on npm, binary `aegis`): `scan [paths…] [--staged | --history [--since]]
    [--format text|json|sarif] [--baseline file] [--no-stage2] [--fail-on low|medium|high]`,
    `baseline create|update`, `hook install|uninstall`, `version`. SARIF 2.1.0 with
    `partialFingerprints`, and one rule per severity, because GitHub reads an alert's severity from
    its rule.
*   **GitHub Action** (`action.yml`, composite): runs the CLI, writes SARIF, uploads via
    `github/codeql-action/upload-sarif`, fails per `fail-on`.

### Website and demo (`site/`)

*   Astro static site (start page with the demo, docs), deployed to Vercel from `site/`.
*   The demo bundles `core` stage-1 + features and onnxruntime-web; the WASM binary and the stage-2
    model are delivered as same-origin **script modules** (bytes inlined as base64) and handed to ORT
    via `env.wasm.wasmBinary`, `numThreads = 1`, `proxy = false`, so ORT never calls `fetch`.
*   Response headers (`site/vercel.json`): one policy for every page, `default-src 'none'` with
    `connect-src 'none'; worker-src 'none'; form-action 'none'`; scripts, styles, fonts and pictures
    come from the site itself. A Playwright test asserts (1) the demo works, (2) no request is made
    after load while scanning, (3) a `fetch` to another origin *and* to the same origin from the page
    is blocked with a `securitypolicyviolation` event. ADR-0010.

---

## Performance budgets

Results are committed under `docs/results/perf/` with the description of the machine. Activation and
the stage-1 perf test run on every pull request; the benchmarks run in their own workflows, on a pull
request that changes what they measure and on demand.

| Budget | Target | Measured by |
|---|---|---|
| Extension activation | < 200 ms (activate() wall time) | the installed package in a real VS Code, `test/e2e/suite.cjs` |
| Scan on save (300 to 500 lines, stage-1 + stage-2) | p95 < 50 ms | `src/tools/scanBench.ts` on microsoft/vscode |
| Stage-1 only, 300 to 500 lines | p95 < 25 ms | `src/tools/scanBench.ts` |
| Stage-2 inference | p95 < 1 ms per batch of 64 candidates (native) | `src/tools/scanBench.ts` |
| Indexing throughput | ≤ 5 min per 10k files on 4 threads. **Missed: 8 to 12 min**, depending on the processor (see below) | `src/tools/searchBench.ts repo` on a pinned OSS repo |
| Query latency (warm, 100k chunks) | p95 < 150 ms | `src/tools/searchBench.ts scale` |
| Memory | index RSS delta ≤ 500 MB at 100k chunks; cap `aegis.search.maxChunks` (default 200k) | `src/tools/searchBench.ts scale` (`process.memoryUsage`) |
| Workspace scan | ≥ 1,000 files/s stage-1, recorded with stage-2 | `src/tools/scanBench.ts` |
| VSIX size | ≤ 60 MB per platform | `scripts/package-vsix.mjs` stops the build |

**The indexing budget is missed.** A pinned repository of 7,330 files gives 105,036 chunks, 14 per file,
and 200 to 290 chunks per second are embedded on the four threads of a GitHub runner. That is 8 to 12
minutes per 10,000 files. It happens once, in the background: files that are done can be searched
meanwhile, and later only changed files are embedded again. Numbers: `docs/results/search/README.md`.

**Keeping activation under 200 ms.** `activate()` only registers providers and commands. Heavy
modules (ONNX Runtime, tree-sitter, the index) load lazily on first use through dynamic `require`.
The activation event stays `onStartupFinished`.

## Failure modes

| Failure | Detection | Behaviour |
|---|---|---|
| Embedding model missing / hash mismatch | downloader verification | Search shows "model not installed" with a retry action; secret detection unaffected. |
| Download interrupted | `.part` file present | Next attempt resumes with `Range`; server ignoring `Range` (200) → restart from 0. |
| Stage-2 model fails to load (corrupt VSIX, unsupported CPU) | `InferenceSession.create` throws | Editor: vendor rules only, the status bar warns and gives the reason. CLI: exit code 2, unless `--no-stage2` is given. Neither falls back to the entropy gate on its own (ADR-0001). |
| Native ORT binary missing for platform | `require` throws | WASM backend (onnxruntime-web in Node) is used; slower but correct. darwin-x64 always uses it. |
| Worker crash | `error`/`exit` event | Pool restarts the worker (max 3 restarts / 5 min), in-flight batch retried once, then marked failed. |
| Index corrupted / version mismatch | manifest checksum / version | Discard and rebuild in the background. |
| Huge workspace | chunk count reaches `maxChunks` | Stop indexing, warn with the setting name. |
| Files > 1 MiB | size | Vendor rules only (about 10 ms per MB); over 16 MiB not read. The summary, JSON and SARIF state how many. |
| Binary files | NUL-byte sniff | Skipped and counted. |
| More than 2,000 candidates in a file | extractor | Those behind a credential name are scored first; the number left out is stated. |
| Git not installed / not a repo | spawn error / exit code | History scan and hook commands show an actionable error. |
| Pathological regex input | per-file candidate cap + size limits | Bounded work; regexes are reviewed for catastrophic backtracking (no nested quantifiers). |
| Malicious `.aegis-baseline.json` | JSON schema validation | Invalid file ignored with a warning; never executed. |

## Threat model (STRIDE, focused on the privacy promise)

Assets: source code, secrets found in it, the user's trust that nothing leaves the machine.

| Threat | Vector | Mitigation |
|---|---|---|
| **Information disclosure — code exfiltration** | A future change or dependency opens a socket | Guard is the only network module; static bundle scan + runtime socket test in CI; dependencies audited; the one download is asked for first. |
| **Information disclosure — secrets in logs** | Findings printed in output channel / SARIF / telemetry | Only masked previews (`ab••••yz`) are ever shown or written; SARIF contains masked snippets; no telemetry exists. A test greps all output for the raw token. |
| **Information disclosure — secrets in baseline** | Baseline committed to a public repo | HMAC-SHA256 fingerprints with a per-baseline random salt; raw values never written. Low-entropy passwords could still be brute-forced from a fingerprint; documented in ADR-0009. |
| **Tampering — model supply chain** | Swapped model file on the CDN | SHA-256 pinned in a committed manifest; URLs pinned to commit SHAs; mismatch → refuse. |
| **Tampering — release artifacts** | Modified VSIX / npm tarball | Built in GitHub Actions from tags; npm provenance; SHA-256 checksums + CycloneDX SBOM attached to GitHub Releases. |
| **Elevation — quick-fix writes** | Path traversal in `.env` path | `.env` path resolved inside the workspace folder only; no shell invocation. |
| **Elevation — git invocation** | Crafted file names in history | `execFile` with argument arrays, never a shell string. |
| **Denial of service** | Huge or adversarial files | Size limits, candidate cap, cancellable scans, worker restarts bounded. |
| **Information disclosure — secrets in the search index** | Index files under the editor's storage folder | Credentials are blanked before chunking, `.env` and key files are never read, files are written with mode 0600. |
| **Spoofing — webview** | Script injection via file contents in search results | Webview CSP `default-src 'none'`, nonce scripts, results rendered with `textContent` only. |
| **Demo page leaks pasted code** | Bug or injected script sends text | CSP `connect-src 'none'`, `form-action 'none'`, no third-party scripts; enforced by test. |

## Observability

Aegis has no telemetry by design, so observability is local:

*   **Output channel "Aegis"** with levelled logs (the level is set with VS Code's *Developer: Set Log
    Level*), never containing raw secrets or code.
*   **Status bar** shows the state (ready, indexing n%, or running without the stage-2 model, with the
    reason) and opens *Verify Offline Mode*.
*   ***Aegis: Verify Offline Mode*** reports allowed and blocked connections since activation and the
    state of every model file.
*   **Coverage.** A clean result never hides a file nobody read: the CLI summary, the JSON `stats`,
    the SARIF `invocations` and the editor's notification state how many files were skipped, checked
    with the vendor rules only, or held more values than the model scores. `--verbose` names them.

## Testing strategy

| Layer | Tooling | What it covers |
|---|---|---|
| Unit | Vitest | rules, entropy, features, scorer decision logic, baseline/HMAC, SARIF writer, BM25, HNSW (recall@10 vs brute force ≥ 0.95), RRF, chunker per language, downloader, guard, env-var quick-fix text edits per language, history parser. |
| Property | fast-check | candidate extractor never returns spans outside text; masking never reveals more than 4 chars; HNSW search returns valid ids; baseline round-trip; feature vector finite and fixed length. |
| Parity | Vitest + Python | TS features == committed fixtures used for training; ONNX native vs WASM probabilities equal within 1e-6; Python ORT vs Node ORT on the same rows. |
| Contract | Vitest | SARIF validated against the official 2.1.0 JSON schema; worker message protocol. |
| Extension | Vitest with a small `vscode` stand-in | activation, diagnostics, hover, code actions, workspace scan with cancellation, search controller and view, offline verification. |
| Egress | Vitest (Node harness) | static bundle scan + runtime socket interception across scan/index/search/CLI. |
| Search view | Playwright in Chromium | the built webview in three themes and three widths: keyboard, contrast and other axe checks, CSP. |
| E2E (site) | Playwright | demo works; CSP blocks all connections; 375/768/1440 without overflow; axe accessibility checks; links of every page. |
| Performance | bench scripts | budgets table; JSON results committed. |
| ML | pytest | generators produce valid formats (checksums), miner license filter, split leakage checks (no repo in two splits), metric functions vs scikit-learn. |
| Release | `@vscode/test-electron`, CI matrix | every platform VSIX installed into VS Code on its native runner (Linux also on 1.85.0): activation time, a finding, the stage-2 model, indexing, a search and a changed file, no blocked connection. |

Coverage thresholds in CI: `src/core/**` and `src/net/**` ≥ 90% lines, overall ≥ 80%.

## Release strategy

*   **Versioning:** SemVer; `CHANGELOG.md` in Keep-a-Changelog format; tags `vX.Y.Z` trigger releases.
*   **Build:** one workflow builds five platform VSIXes (`vsce package --target <t>` on a staging
    directory that contains only that platform's ONNX Runtime binaries), the CLI tarball, a CycloneDX
    SBOM, and `SHA256SUMS`.
*   **Verify:** each VSIX is installed into a headless VS Code on its native runner (windows-latest,
    ubuntu-latest, ubuntu-24.04-arm, macos-latest arm64, macos x64 image) and smoke-tested.
*   **Publish:** GitHub Release (always); VS Code Marketplace (`vsce publish --packagePath`, needs
    `VSCE_PAT`), Open VSX (`ovsx publish --packagePath`, needs `OVSX_PAT`), npm
    (`npm publish --provenance` from `cli/`, trusted publishing or `NPM_TOKEN`). Each publish job is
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
*   **Reason for rejection:** Rejected by author: fails G1 and G2 by construction.

### Alternative B: Fine-tuned transformer as the only stage-2

*   **Pros:** learns context from raw text; can generalise across formats.
*   **Cons:** 10–100× slower per candidate on CPU; larger download; harder to explain.
*   **Reason for rejection:** Rejected by author as the default; kept as a measured experiment that
    ships only if it beats the GBM within the latency budget (ADR-0003).

### Alternative C: Remote embedding API for search

*   **Pros:** better embeddings, no local CPU cost.
*   **Cons:** sends code off the machine.
*   **Reason for rejection:** Rejected by author: violates the core promise.

### Alternative D: Native vector database (LanceDB / sqlite-vec / hnswlib-node)

*   See ADR-0005. Rejected for the default because each adds a native binary per platform, while the
    workspace scale (≤ 200k chunks) is well within pure-TS HNSW's range.

---

## Non-Functional Requirements

*   **Security & privacy:** see Threat model. No telemetry. Masked previews only.
*   **Compatibility:** VS Code ≥ 1.85 (Electron 27, Node 18.18) — bundles target `node18`.
*   **Accessibility:** webview and site meet WCAG 2.1 AA; full keyboard operation; respects
    `prefers-reduced-motion`.
*   **Rollout & rollback:** feature settings (`aegis.stage2.enabled`, `aegis.search.enabled`) allow
    disabling each subsystem without uninstalling.

---

## Detailed Implementation Plan

Implementation lands in small PRs, in this order. File lists are exhaustive for each PR.

1.  **Core restructure + egress guard + downloader** — move `src/secrets/*` to `src/core/secrets/*`
    (no behaviour change), add `src/net/{guard,downloader,manifest.json}`, replace
    `scripts/download-model.mjs` with a thin wrapper over the downloader, ESLint
    `no-restricted-imports` per boundary, egress tests, remove placeholder `aegis.hello`, implement
    *Verify Offline Mode*.
2.  **Stage-2 features + ML pipeline** — `src/core/secrets/{candidates,features}.ts`,
    `src/ml/featurize.ts` (Node CLI for Python), `ml/` package (generators, miner, injection,
    dataset, train, calibrate, export, evaluate), committed results.
3.  **Stage-2 runtime** — `src/core/secrets/stage2.ts` (decision logic, runtime-agnostic),
    `src/runtime/stage2Loader.ts` (ORT native/WASM), `src/extension/stage2Service.ts`, hover shows
    probability, models in `models/`.
4.  **Competitor benchmark** — `ml/aegis_ml/bench.py`, `docs/results/benchmark/`.
5.  **Developer workflow** — code actions, baseline, workspace + history scans, hook installer,
    `src/cli/*`, `cli/package.json`, SARIF, `action.yml`, `.pre-commit-hooks.yaml`.
6.  **Semantic search** — `src/core/search/{bm25,hnsw,rrf,tokenize}.ts`,
    `src/search/{parser,pool,searchIndex,indexer}.ts`, `src/workers/{inference,search}.worker.ts`,
    `src/extension/search/{service,controller,view,register}.ts`, `src/webview/search/`,
    CodeSearchNet evaluation, speed benchmarks.
7.  **Release** — CI matrix, `scripts/package-vsix.mjs`, `release.yml`, SBOM, smoke tests.
8.  **Site** — `site/` Astro project, demo, CSP, Playwright + Lighthouse CI, Vercel project.
9.  **Docs** — README, CHANGELOG, CONTRIBUTING, SECURITY, issue/PR templates, results pages.

### Verification Plan

*   **Build:** `npm run build`, `npm run package:all`
*   **Unit/property/parity:** `npm test`
*   **Installed package in VS Code:** `npm run package`, then `npm run test:e2e`
*   **Static analysis:** `npm run typecheck`, `npm run lint`
*   **ML:** `uv run --project ml pytest`, `make -C ml all` (regenerates data, trains, evaluates)
*   **Site:** in `site/`: `npm run build`, `npx playwright test`, `npm run lighthouse`
*   **Coverage:** core/net ≥ 90% lines; overall ≥ 80%

---

### Additional Resources

*   ADRs: [`docs/adr/`](./adr/)
*   Results: [`docs/results/`](./results/)
*   gitleaks rules (source of several stage-1 regexes): https://github.com/gitleaks/gitleaks
*   detect-secrets: https://github.com/Yelp/detect-secrets
*   SARIF 2.1.0: https://docs.oasis-open.org/sarif/sarif/v2.1.0/
*   Reciprocal Rank Fusion: Cormack, Clarke & Büttcher, SIGIR 2009
*   HNSW: Malkov & Yashunin, 2016 (arXiv:1603.09320)
*   CodeSearchNet: Husain et al., 2019 (arXiv:1909.09436)

### Future Improvements

*   Int8 scalar quantisation of stored vectors (4× memory reduction) once indexes exceed 200k chunks.
*   Per-language stage-2 context features from tree-sitter (string-literal node kinds) instead of
    regex heuristics.
*   Incremental HNSW persistence (append-only segments) instead of full rewrite on compaction.

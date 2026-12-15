# Aegis

Aegis finds leaked credentials in your code and searches your code by meaning. Everything runs on
your own machine, in VS Code, in the terminal and in CI.

[![CI](https://github.com/anonymousz77/aegis/actions/workflows/ci.yml/badge.svg)](https://github.com/anonymousz77/aegis/actions/workflows/ci.yml)
[Website and browser demo](https://aegis-secretscan.vercel.app) ·
[Documentation](https://aegis-secretscan.vercel.app/docs/install) ·
[Results](https://aegis-secretscan.vercel.app/results) ([files](docs/results)) ·
[Scan history dashboard](https://aegis-secretscan.vercel.app/dashboard) ·
[Design](docs/DESIGN.md)

![Aegis in VS Code: findings, the quick fix, and a search by meaning](docs/media/aegis.gif)

*   **Finds keys that no rule knows.** Vendor rules and an entropy check propose strings, then a
    small local model decides. It looks at the string and the code around it, so a commit hash or an
    ID stays quiet and a key of an unknown vendor does not.
*   **Finds code by description.** Ask for "retry with growing delays" and get the function. Functions and
    classes of 11 languages are indexed as units; keyword and meaning search are combined.
*   **Sends nothing.** One small module is the only code that may connect, and it allows one thing: the pinned,
    verified model for search, after you agree. Tests check the built files and trace the connections of a running
    scan and search. **Aegis: Verify Offline Mode** shows what the module allowed and refused. The model can also come
    from a folder, for computers without internet access.
*   **Hides nothing.** The terminal's report says how many files were skipped, left out because git ignores them, or
    checked less closely. A
    damaged model stops the scan instead of weakening it.

## Quickstart

**VS Code.** Download the package for your system from the
[latest release](https://github.com/anonymousz77/aegis/releases/latest) and install it:

```bash
code --install-extension aegis-linux-x64-1.0.3.vsix   # or win32-x64, darwin-arm64, darwin-x64, linux-arm64
```

Open a folder. Findings appear as you type, in the editor and under *Problems*. For search, open the
Aegis view in the sidebar.

**Terminal.** Needs Node.js 18.18 or later:

```bash
npm install -g https://github.com/anonymousz77/aegis/releases/latest/download/aegis-secretscan.tgz
aegis scan .                 # the files of a folder, without what git ignores
aegis scan --history         # every commit of the current branch
aegis hook install           # check staged changes before every commit
```

**GitHub Actions.** Findings show up under *Security › Code scanning*. In a private repository that needs GitHub Code
Security; without it, add `with: { upload-sarif: 'false' }` and read the log:

```yaml
permissions: { contents: read, security-events: write }
steps:
  - uses: actions/checkout@v4
  - uses: anonymousz77/aegis@v1.0.3
```

## How it works

```mermaid
flowchart LR
  code[Changed file] --> rules[Vendor rules]
  code --> entropy[Entropy and context]
  rules -->|reported, whatever the model says| finding[Finding]
  entropy -->|candidates| features[79 features]
  features --> model[Boosted trees, ONNX]
  model -->|above the threshold| finding
  model -->|below| quiet[Not reported]
  finding --> uses[Editor, terminal, SARIF]

  files[Workspace] --> chunks[Functions and classes, tree-sitter]
  chunks --> embed[MiniLM int8, worker pool]
  chunks --> bm25[BM25]
  embed --> hnsw[HNSW index]
  hnsw --> fuse[Rank fusion]
  bm25 --> fuse
  fuse --> results[Search results]
```

[docs/DESIGN.md](docs/DESIGN.md) describes the architecture and [docs/adr](docs/adr) records the
decisions and what was rejected.

## Results

Every number links to the files it comes from.

**Credentials.** 27 open-source repositories the model never saw, and 8,581 generated credentials placed into
their files. The model was scored on them once ([all figures and weak spots](docs/results/stage2)). Matches of vendor rules do not
count as false alarms here, because the model has no say in them:

| | Rules and entropy | With the model | Target |
|---|---:|---:|---:|
| Credentials found | 73.6% | **99.1%** | 95% |
| Clean files with a false alarm, per 1,000 | 311 | **3.95** | 5 |
| Clean files with a high-severity false alarm, per 1,000 | – | **0.92** | 1 |

**Other scanners** on the same 1,450 generated credentials and 2,044 real files, with their default rules and
without online checks ([raw findings](docs/results/benchmark)):

| | Found | Found, invented vendors | Clean files with a false alarm, per 1,000 |
|---|---:|---:|---:|
| **Aegis** | **99.4%** | **100%** | 5.4 |
| gitleaks 8.30.1 | 61.9% | 44% | **3.4** |
| TruffleHog 3.100.1 | 39.4% | 0% | 3.9 |
| detect-secrets 1.5.0 | 61.7% | 42% | 24.0 |

The credentials come from the same generator as the training data, which favours Aegis. This comparison ran twice, the
second time for version 1.0.0, which reports one more example password. It counts every finding in these clean files: 11
files for Aegis, and 3 with high severity (1.5 per 1,000). That is more than in the first table, whose sample is larger and
leaves vendor rules out. The invented vendors are 50 credentials, so 100% is a rough figure.

**Search.** 3,000 test questions from CodeSearchNet in six languages ([details](docs/results/search)):

| | MRR@10 | In the first ten |
|---|---:|---:|
| Keywords only | 0.606 | 79.9% |
| Meaning only | 0.520 | 70.5% |
| **Both, as shipped** | **0.653** | **84.8%** |

**Speed** on GitHub runners with four threads, whose processors differ ([fast](docs/results/perf/scan.json) and
[slow](docs/results/perf/scan-epyc-7763.json) scan, [search](docs/results/search)):

| | Measured | Budget |
|---|---:|---:|
| Scan on save, 300 to 500 lines, p95 | 3.9 to 11.5 ms | 50 ms |
| Workspace scan with the model, one thread | 231 to 569 files/s | – |
| Typed question, model included, p95 (7,330 files) | 14 to 20 ms | 150 ms |
| Both searches among 100,000 random blocks, without the model, p95 | 107 to 129 ms | 150 ms |
| First index of 10,000 files | **8 to 12 min, missed** | 5 min |

## Limitations

*   **Recall on real leaks is not measured.** The credentials in the tests are generated; real ones are messier, so
    expect fewer to be found.
*   **Kinds of credentials the model was never trained on** are found 86% of the time on average, and
    passwords only 33% if passwords are left out of training. The target was 90%.
*   **One credential in five gets medium instead of high severity.** The hook, the command line and the action stop at
    medium for that reason.
*   **Some hashes and IDs raise a false alarm** when their name says nothing, such as a commit hash in a variable
    called `release`. The picture above shows one: the merchant ID on line 8.
*   **Files in UTF-16 are not read**, such as those that `>` writes in Windows PowerShell 5.1. The report counts them as
    binary files.
*   **Aegis does not check whether a key still works.** That would need the network.
*   **The first search index takes a while**, and search covers 100,000 blocks of code per folder by default, about 7,000
    files. Secrets are blanked before indexing, as far as Aegis recognises them.
*   **Intel Macs** run the search model on WebAssembly, because ONNX Runtime has no native build for them.

## Roadmap

*   Lower-case `bearer` headers and unquoted query strings, which the next model has to be trained with.
*   A benchmark on labelled real-world leaks next to the generated ones.
*   Native search speed on Intel Macs, where ONNX Runtime has no build and Aegis uses WebAssembly.

## Development

```bash
git clone https://github.com/anonymousz77/aegis && cd aegis
npm ci
npm run build
npm test                     # unit and integration tests
npx playwright install chromium && npx playwright test   # the search view in a browser
npm run package              # the extension for this system
```

[CONTRIBUTING.md](CONTRIBUTING.md) has the details, also for the training pipeline in [`ml/`](ml/README.md).
Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE)

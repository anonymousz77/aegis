# Contributing to Aegis

Bug reports, missed credentials and false alarms are as welcome as code. Use the issue forms, and
never paste a real credential: describe its shape or change its characters.

## Set up

You need Node.js 22 and git.

```bash
git clone https://github.com/anonymousz77/aegis
cd aegis
npm ci
npm run build
```

On Linux x64, set `ONNXRUNTIME_NODE_INSTALL=skip` before `npm ci`. Otherwise the installer of ONNX Runtime downloads a
large CUDA package that Aegis does not use.

Open the folder in VS Code and press `F5` for a second window that runs the extension.

## Where things are

| Folder | Content |
|---|---|
| `src/core/` | Detection and search without VS Code or Node.js imports; shared by the extension, the command line and the website |
| `src/extension/` | Everything that touches the VS Code API |
| `src/cli/`, `cli/` | The `aegis` command and its npm package |
| `src/net/` | The network guard, the only code that may open a connection |
| `src/search/`, `src/workers/` | The search index and its worker threads |
| `ml/` | Training and evaluation of the model ([`ml/README.md`](ml/README.md)) |
| `site/` | The website and its demo. Needs Node 24. In `site/`: `npm ci`, `npm run build`, `npm test` (once before: `npx playwright install chromium`) |
| `docs/` | [Design](docs/DESIGN.md), [decisions](docs/adr/README.md) and [results](docs/results) |

## Before you open a pull request

```bash
npm run typecheck
npm run lint
npm test -- --coverage       # fails below the coverage limits
npm run test:ui              # the search view in a browser; once: npx playwright install chromium
npm run package && npm run test:e2e   # the packaged extension in a real VS Code
```

CI runs the same and scans every commit for credentials.

## Rules that are easy to break

*   **No network calls outside `src/net/guard.ts`.** A test reads the bundles and fails on any other.
*   **No complete credential in a file, not even a made-up one.** Put test values together from parts;
    [`test/helpers/fakeSecrets.ts`](test/helpers/fakeSecrets.ts) shows how.
*   **Features are computed in TypeScript only** (`src/core/secrets/features.ts`). Training calls the same
    code. A change there needs a new feature schema version and a newly trained model.
*   **The test repositories are scored once per model.** Tune on the validation ones.
*   **Numbers in the documentation come from committed result files**, speed from GitHub's machines.
*   A decision that is hard to undo gets a record in `docs/adr/`.

Write commit messages in the imperative: `fix(search): follow renamed folders`.

By contributing you agree that your contributions are licensed under [Apache-2.0](LICENSE).

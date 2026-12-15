# Changelog

All notable changes to Aegis (extension, command line and GitHub Action) are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Website: optional accounts with a dashboard of past scans. Add the JSON report of `aegis scan`; it is read in the browser and
  only counts are kept (findings by severity, vendor and source, files, version). Reports and accounts can be deleted at once.
- Website: a results page with every figure from the result files, the targets that were missed included, and this list of changes.
- Website: light and dark colours, and an automatic choice that follows your clock.
- Website: the cards of the start page in three dimensions: watch them being punched and sorted, and turn them by hand.
- Website: touch a card, on the deck or flat, and it opens a ticket: what the string is, why it fell or stayed, and what to do.
  The card rings like steel when touched; the Sound switch turns that off.
- Website: put the cards of your own text on the 3D deck, and on the dashboard see each saved scan card by card. The dashboard
  now also keeps, for the first 18 findings of a report, each one's severity, source and vendor; never where it is or what it says.

## [1.0.3] - 2026-12-15

Detection, model and search results are the same as in 1.0.0.

### Fixed

- Command line: a folder typed in other letter case (`aegis scan SRC` for `src`) is scanned on Windows and macOS. It ended with
  a warning and no findings before.
- Command line: a pre-commit hook that Aegis cannot extend is refused with one sentence instead of a stack trace.

## [1.0.2] - 2026-12-15

Detection, model and search results are the same as in 1.0.0.

### Changed

- Command line: the report counts what was left out because git ignores it, or because it is a link, another repository or a
  dependency folder. `--verbose` names these.
- Command line: a file you name is scanned even if git ignores it, for example `aegis scan .env`.
- Command line: a history scan says that it covers the current branch.

### Fixed

- The license notice of gitleaks, whose patterns 14 rules are based on, and the notices of the software inside ONNX Runtime are
  part of the packages.
- The software bill of materials lists only what the packages contain.

## [1.0.1] - 2026-12-15

Detection, model and search results are the same as in 1.0.0.

### Fixed

- `LICENSE` is the official text of the Apache License 2.0. The file in 1.0.0 was not: some sentences differed.
- `aegis scan --help`, `aegis baseline --help` and `aegis hook --help` print the help instead of an error.
- Search view: screen readers and voice control now use the same name for a result as the one on screen.

## [1.0.0] - 2026-12-15

### Added

- Two-stage secret detection: vendor rules and entropy propose candidates, an on-device model decides.
- Semantic code search: a local language model, a vector index and keyword search, with a view in the sidebar.
- Quick fixes: move a secret to an environment variable, add it to the baseline, allow it everywhere.
- Workspace scan, git history scan and a pre-commit hook.
- `aegis` command line (npm package `aegis-secretscan`) with text, JSON and SARIF output.
- GitHub Action with code scanning upload.
- Network guard: the search model is the only download, pinned by address and SHA-256. *Verify Offline Mode* shows every request.
- ONNX Runtime's own telemetry is switched off before the library loads. A test on GitHub traces the connections.
- *Install Search Model from Folder*, for computers without internet access. Every release carries the files.
- Every report states how many files were skipped, checked with the vendor rules only, or held more values than the model scores.
- The command line stops with an error when its model is damaged, instead of deciding in another way.
- Detects secrets in untrusted folders too. Everything that runs git waits until the folder is trusted.
- One package per platform: Windows x64, macOS on Apple silicon and Intel, Linux x64 and arm64.

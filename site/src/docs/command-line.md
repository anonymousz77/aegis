---
title: Command line
description: Scan files, staged changes or the whole git history, and write text, JSON or SARIF.
order: 4
---

```sh
aegis scan                          # the current folder
aegis scan src config.yml           # some paths
aegis scan --staged                 # what the next commit adds
aegis scan --history --since 2026-01-01
```

## Options of `scan`

| Option | Meaning |
|---|---|
| `--format text\|json\|sarif` | Output format |
| `--output <file>` | Write to a file |
| `--fail-on low\|medium\|high\|never` | Severity that makes the command fail, `medium` by default |
| `--baseline <file>`, `--no-baseline` | Which accepted findings to leave out |
| `--no-stage2` | Rules and entropy only |
| `--max-file-size <bytes>` | Check larger files with the rules only, 1 MB by default |
| `--verbose` | Name the files that were not checked in full |

The exit code is 0 when nothing was found at or above `--fail-on`, 1 when something was, and 2 after an error. A damaged model is an error: the scan stops instead of continuing with weaker checks.

Files over 16 MB and binary files are not read. What git ignores is left out, and so are links and repositories inside the folder; outside a repository, dependency folders such as `node_modules` are. The summary counts all of these, and `--verbose` names them. A file you name yourself is always scanned: `aegis scan .env`.

## Start with a repository that already has findings

```sh
aegis baseline create
git add .aegis-baseline.json
```

From then on only new findings are reported. The file holds salted fingerprints and no values. In a pull request, look at changes to this file as carefully as at code: an entry in it hides a finding. `aegis baseline update` drops findings that are gone.

## Before every commit

```sh
aegis hook install
```

This works next to an existing hook and with husky. `aegis hook uninstall` removes it.

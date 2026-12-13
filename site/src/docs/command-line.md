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

The exit code is 0 when nothing was found at or above `--fail-on`, 1 when something was, and 2 after an error.

## Start with a repository that already has findings

```sh
aegis baseline create
git add .aegis-baseline.json
```

From then on only new findings are reported. The file holds salted fingerprints and no values. `aegis baseline update` drops findings that are gone.

## Before every commit

```sh
aegis hook install
```

This works next to an existing hook and with husky. `aegis hook uninstall` removes it.

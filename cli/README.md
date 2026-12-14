# aegis-secretscan

The `aegis` command-line scanner from [Aegis](https://github.com/anonymousz77/aegis). It finds hard-coded credentials using vendor rules and an on-device model, which is part of the package. It runs fully offline: no network module is imported, and a test enforces this.

```sh
npm install -g https://github.com/anonymousz77/aegis/releases/latest/download/aegis-secretscan.tgz
aegis scan     # working tree (respects .gitignore)
```

## Commands

| Command | What it does |
|---|---|
| `aegis scan [paths…]` | Scans files: tracked and untracked, not ignored unless you name the file itself (`aegis scan .env`). Outside a git repository it walks the directory and skips `node_modules`, VCS and virtualenv folders. |
| `aegis scan --staged` | Scans lines added in the index (for pre-commit hooks). The full staged blob gives the detector its context, but only added lines are reported. |
| `aegis scan --history [--since <date>]` | Scans every line ever added on the current branch, including merge resolutions. Reports each secret once, at the oldest commit that added it. |
| `aegis baseline create` / `update [paths…]` | Records current findings in `.aegis-baseline.json` so later scans report only new ones. `update` keeps the salt, and with paths it refreshes only those. |
| `aegis hook install` / `uninstall` | Adds or removes a marked block in the repository's `pre-commit` hook. Honours `core.hooksPath` and husky, and chains into an existing shell hook. |
| `aegis version` | Prints the version. |

### Options for `scan`

| Option | Default | |
|---|---|---|
| `--format text\|json\|sarif` | `text` | SARIF 2.1.0 carries `partialFingerprints`, so GitHub code scanning de-duplicates alerts across runs. |
| `--output <file>` | stdout | Writes the report to a file and prints a one-line summary on stderr. |
| `--fail-on low\|medium\|high\|never` | `medium` | Exit code 1 when any finding is at or above this severity. |
| `--baseline <file>` / `--no-baseline` | `.aegis-baseline.json` at the repository root, if present | A path you give is relative to the current directory. |
| `--allowlist <file>` | `.aegis/allowlist.json` if present | Same format as the baseline. Use it for values that are intentionally committed. |
| `--max-file-size <bytes>` | 1 MiB | Larger files are checked with the vendor rules only, and files over 16 MiB (or over this value, if it is higher) are not read. Binary files (a NUL in the first 8 KB, which includes text in UTF-16) are skipped. Every report states how many files each of these concerns. |
| `--no-stage2` | | Vendor rules and the entropy check only. |
| `--verbose` | | Names every file that was skipped or checked less closely, on stderr. |

Exit codes: `0` clean, `1` findings at or above `--fail-on`, `2` usage or runtime error. A path that does not exist is an error, not a clean scan. So is a damaged stage-2 model: the scan stops instead of deciding in another way, unless you pass `--no-stage2`.

## Suppressing findings

- **On the line:** put `aegis-allow` in a comment on the finding's line, or `aegis-allow-next-line` on the line above. This works with any comment syntax.
- **Baseline:** accepts what exists today. It stores `HMAC-SHA256(salt, ruleId + ":" + value)` with a random 32-byte salt, never the value. A baselined secret stays suppressed when lines move.

## Pre-commit framework

```yaml
repos:
  - repo: https://github.com/anonymousz77/aegis
    rev: v1.0.3
    hooks:
      - id: aegis
```

The hook runs the `aegis` binary from your PATH, so install the CLI first.

## GitHub Action

```yaml
- uses: anonymousz77/aegis@v1.0.3
  with:
    fail-on: medium # or high: fewer false alarms, but about one credential in five passes
```

The action writes SARIF and uploads it to code scanning. See [`action.yml`](../action.yml) for every input.

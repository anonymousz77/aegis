---
title: GitHub Actions
description: Scan every pull request and show the findings in GitHub code scanning.
order: 5
---

```yaml
name: Secrets
on: [push, pull_request]
permissions:
  contents: read
  security-events: write
jobs:
  aegis:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: anonymousz77/aegis@v1.0.3
```

The job fails on findings of medium or high severity, and all findings appear under Security → Code scanning. In a private repository that needs GitHub Code Security; without it, set `upload-sarif` to `false`. The action runs only a release file whose signed build statement names this repository.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `path` | `.` | Paths to scan |
| `mode` | `files` | `history` scans every line ever added on the checked-out branch; check out with `fetch-depth: 0` |
| `since` | | With `history`: only commits after this date |
| `max-file-size` | 1 MB | Larger files are checked with the rules only |
| `fail-on` | `medium` | Severity that fails the job |
| `baseline` | `.aegis-baseline.json` | Accepted findings |
| `upload-sarif` | `true` | Send the report to code scanning |

---
title: Credentials in the editor
description: What Aegis reports in VS Code, and the four ways to resolve a finding.
order: 2
---

Aegis checks a file when you open it and while you type. A finding is underlined and listed in the Problems panel. The message never shows the value.

## Resolve a finding

Put the cursor on it and open the quick fixes.

- **Move Secret to Environment Variable** replaces the value with your language's way to read a variable, writes the value to `.env` and adds `.env` to `.gitignore`.
- **Add Secret to Baseline** accepts a known finding for the whole team.
- **Allow here** adds an `aegis-allow` comment to the line.
- **Allow Value Everywhere** accepts this value in every file.

Moving a key out of the code does not make it secret again. If it was ever pushed, revoke it first.

## Look further back

**Aegis: Scan Workspace for Secrets** checks the files of the folder, and says how many it could not read in full. It leaves out `node_modules`, Python environments and the data of git. **Aegis: Scan Git History for Secrets** checks every line that was ever added on the current branch, also in deleted files.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `aegis.secretsSeverityThreshold` | `medium` | Lowest severity that is reported |
| `aegis.stage2.enabled` | `true` | Let the model decide; off means rules and an entropy check |
| `aegis.search.askBeforeDownload` | `true` | Ask before the one download that search needs |

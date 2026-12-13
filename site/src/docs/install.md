---
title: Install
description: Install Aegis in VS Code, in the terminal, as a pre-commit hook or in GitHub Actions.
order: 1
---

## VS Code

Aegis needs VS Code 1.85 or later. There is one package per system, because each holds its own copy of the model runtime.

1. Open the [latest release](https://github.com/anonymousz77/aegis/releases/latest).
2. Download the package for your system: `win32-x64`, `darwin-arm64` (Apple silicon), `darwin-x64` (Intel Mac), `linux-x64` or `linux-arm64`.
3. In VS Code, run **Extensions: Install from VSIX…** and choose the file.

Detection starts with the next file you open. There is nothing to set up.

## Terminal

The command line needs Node.js 18.18 or later.

```sh
npm install -g https://github.com/anonymousz77/aegis/releases/latest/download/aegis-secretscan.tgz
aegis scan .
```

## Check a download

Every release has a `SHA256SUMS` file and a signed statement of which workflow built it. With the GitHub CLI:

```sh
gh attestation verify aegis-secretscan.tgz --repo anonymousz77/aegis
```

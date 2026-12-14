---
title: Search by meaning
description: Find code by describing what it does. The index and the model stay on your machine.
order: 3
---

Open the Aegis view, or press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>F</kbd> (<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>F</kbd> on a Mac). Describe the code you are looking for, such as “retry a request with a growing delay”.

## The first time

Search needs a 23 MB model. Aegis asks, downloads its three files from fixed addresses and checks their fingerprints. Then it indexes the folder, starting with the files you changed last. You can search while that runs.

Without internet access, download `aegis-search-model.tgz` from the [release page](https://github.com/anonymousz77/aegis/releases/latest) on another computer, unpack it and choose **Install from Folder** in the Aegis view. The fingerprint is checked in the same way.

## What is indexed

Functions, classes and blocks of TypeScript, JavaScript, Python, Go, Java, Rust, C#, C++, Ruby, PHP and Bash. Other text files are indexed in overlapping pieces.

Files that git ignores, dependency folders, lockfiles, `.env` files and key files are always left out. Credentials inside other files are blanked before anything is stored, as far as Aegis recognises them ([limits](/docs/privacy)).

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `aegis.search.enabled` | `true` | Turn search off entirely |
| `aegis.search.exclude` | build folders | More patterns to leave out |
| `aegis.search.maxChunks` | `100000` | Upper limit of indexed pieces, about 4 KB of memory each |

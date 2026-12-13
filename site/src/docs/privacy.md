---
title: Privacy
description: What Aegis may connect to, how that is enforced, and how to check it yourself.
order: 6
---

Finding credentials uses no network. The rules and the model are part of the extension.

Search needs one model. It is the only thing Aegis ever downloads: three files, each from a fixed address, each checked against a SHA-256 fingerprint before it is opened.

## How it is enforced

All network code is in one module, the guard. It allows a request only if the address is on that list. Tests on every change read the finished program and fail if any other part could open a connection. Other tests run detection, indexing, search and the command line with the network functions replaced by traps, and fail if one is touched.

## Check it

Run **Aegis: Verify Offline Mode**. It shows how many requests were allowed and how many were blocked since VS Code started.

## What is stored

The search index is kept in VS Code's storage folder for the workspace. It holds pieces of your code and their vectors, with credentials blanked. **Aegis: Rebuild Search Index** throws it away and starts again. Aegis has no telemetry.

## This website

The site is served with `connect-src 'none'`. Your browser blocks every request a page could make with your text, also to this site. The scanner arrives as a script, so it needs no connection either.

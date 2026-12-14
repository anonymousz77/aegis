---
title: Privacy
description: What Aegis may connect to, how that is enforced, and how to check it yourself.
order: 6
---

Finding credentials uses no network. The rules and the model are part of the extension.

Search needs one model. It is the only thing Aegis ever downloads: three files, each from a fixed address, each checked against a SHA-256 fingerprint before it is opened.

## How it is enforced

All network code is in one module, the guard. It allows a request only if the address is on that list. Tests on every change read the finished program and fail if any other part could open a connection. Other tests run detection, indexing, search and the command line with the network functions replaced by traps, and fail if one is touched.

One library Aegis uses, Microsoft's ONNX Runtime, reports its own usage to Microsoft unless it is told not to. Aegis switches that off before the library starts. A test traces the library's system calls and fails on any attempt to connect.

## Check it

Run **Aegis: Verify Offline Mode**. It shows how many requests were allowed and how many were blocked since VS Code started.

## What is stored

The search index is kept in VS Code's storage folder for the workspace. It holds the words of your code, where they occur, and a vector for every function. The code itself is not copied, and what looks like a credential is blanked first. So is a value assigned to a name such as `password`, as far as Aegis recognises it: in program code only quoted values, in plain text only the first word. A short password written in another way can stay in the index, which lies on your disk like the file itself. **Aegis: Rebuild Search Index** throws it away and starts again. Aegis has no telemetry.

## This website

The site is served with `connect-src 'none'`: your browser refuses every connection the page tries to open, also to this site. The scanner arrives as a script, so it needs none.

A picture or a script can also carry text, in its address. So when the scanner has arrived, and before it reads your text, the page adds a second rule, `default-src 'none'`. From then on your browser loads nothing more for it.

No rule of a browser covers a page that sends you to another address. This page contains no code that does.

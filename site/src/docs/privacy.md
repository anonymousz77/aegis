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

Every page of the site except the six account pages is served with `connect-src 'none'`: your browser refuses every connection the page tries to open, also to this site. The scanner arrives as a script, so it needs none.

A picture or a script can also carry text, in its address. So when the scanner has arrived, and before it reads your text, the page adds a second rule, `default-src 'none'`. From then on your browser loads nothing more for it.

Putting your cards on the 3D deck after that moves them from one part of the page to another; nothing is loaded for it. The sound of a touched card is made by your browser, with no sound file, and only when you touch a card. Turning it off is remembered in this browser alone, as the colour choice is.

No rule of a browser covers a page that sends you to another address. This page contains no code that does.

## Accounts

An account is optional; Aegis does not need one. It keeps the history of your scans on the dashboard.

Six pages belong to it: sign in, create an account, forgotten password, new password, dashboard and account. They are the only pages allowed to connect, and only to one address, the account service (Supabase, servers in Mumbai). Every other page still refuses all connections, and so does the scanner on the start page.

The account holds your email address, the name you give if any, your choice of colours, and for each report you add: the project name you type, the date, the Aegis version and how many findings it had by severity, by vendor and by who found them. For the deck on the dashboard it also keeps, for the first 18 findings by severity, three things each: the severity, who found it (a rule, the model or entropy) and the vendor name. The report file itself is read by your browser. File names, lines, the strings that were found and their fingerprints are never sent; a test on every change fails if they are, and the database refuses any other field on a card.

The database lets each signed-in person read, add and delete only their own rows. On the account page you can delete every report, or the whole account with everything in it. Both happen at once and are not kept in a backup.

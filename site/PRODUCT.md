# Aegis

## Platform

web

## Users

Developers and the people who answer for their code's security. They meet Aegis while working: an
editor open, a repository they may not upload anywhere, and a scanner they have learned to ignore
because it cries wolf. Many work under rules that forbid sending source code to a third party.

## Product purpose

Aegis finds hard-coded credentials and searches code by meaning, entirely on the developer's own
machine. It ships as a VS Code extension, a command line and a GitHub Action.

## Positioning

Two stages: rules and entropy propose everything that looks like a credential, then a small local
model decides. The network guard is the second half of the promise: one pinned, verified model
download for search, nothing else, and a command that shows the count of requests.

## Operating context

The site explains the product and lets a visitor try the real detector on their own text in the
browser, under a policy that forbids the page to open any connection. A results page shows every
measured figure, and a changes page every release.

People who run Aegis on a project can keep an optional account: a dashboard with the history of their
scans as counts (by severity, vendor and source), which greets them by name and keeps their colour
choice. Only the six account pages may connect, and only to the account service; the report itself is
read in the browser (ADR-0015). Colours: light, dark, or automatic by the visitor's clock.

## Capabilities and constraints

- Detection runs without any download. Search needs one 23 MB download after consent.
- Languages with structure-aware search: TypeScript, JavaScript, Python, Go, Java, Rust, C#, C++, Ruby, PHP, Bash.
- Every figure on the site comes from a committed results file. No invented users, quotes or numbers.
- Free and open source, Apache-2.0.

## Brand commitments

The name Aegis. No look is fixed. The extension view takes its colours from the user's editor theme
and stays that way.

## Evidence on hand

`docs/results/` in the repository: model evaluation on held-out repositories, comparison with other
scanners, search quality, speed and memory.

## Product principles

1. Say only what a visitor can check here or in the repository.
2. Show the detector at work before describing it.
3. Privacy is enforced by the browser or the guard, never only promised.
4. Publish weak results next to strong ones.

## Accessibility and inclusion

WCAG 2.2 AA, full keyboard use, reduced motion respected, colour never the only signal.

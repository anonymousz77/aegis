# Dependency audit

`npm audit --omit=dev` must report zero vulnerabilities; CI fails otherwise
(`.github/workflows/ci.yml`, step "Audit production dependencies").

Development-only findings are fixed where a compatible release exists. Any that
remain are listed here with the reason they cannot affect users.

| Advisory | Package (path) | Why it is accepted | Revisit |
|---|---|---|---|
| [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249), [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) (moderate) | `minimatch` 10.2.6 via `@vscode/vsce` 4.1.1 (also used by `ovsx` 1.5.0) | Dev-only. vsce matches our own `.vscodeignore` patterns at packaging time; both issues need attacker-controlled glob patterns. The only patched releases are minimatch 11.x, outside the `^10.2.6` range vsce declares, and forcing a new major onto the tool that decides what ships in the VSIX is a larger risk than a DoS on trusted input. | When vsce declares minimatch 11 |

Last reviewed: 2026-12-13 (`npm audit`: 0 production vulnerabilities; the moderate development findings above).

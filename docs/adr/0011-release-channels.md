# ADR-0011: Platform-specific VSIX + Marketplace, Open VSX, GitHub Releases, npm

*   Status: Accepted
*   Date: 2026-12-11

## Context

Users install from the VS Code Marketplace, VSCodium/Cursor users from Open VSX, air-gapped users
from a VSIX file, and CI users through the CLI/GitHub Action. Credentials for each channel are
separate and may be missing.

## Decision

*   Tag `vX.Y.Z` → `release.yml`: build 5 VSIXes + CLI tarball + CycloneDX SBOM + `SHA256SUMS`;
    smoke-test each VSIX on its native runner; create a GitHub Release; then independent publish jobs:
    Marketplace (`vsce publish --packagePath`, `VSCE_PAT`), Open VSX (`ovsx publish --packagePath`,
    `OVSX_PAT`), npm (`npm publish --provenance --access public` of the release's CLI file). Each job checks for its
    secret and is skipped with a notice when absent.
*   npm package name: `aegis-secretscan` (binary `aegis`); `aegis`, `aegis-cli`, `aegis-scan` are
    taken on npm (checked 2026-12-11).

*   Nothing Aegis ships refers to the npm *name*: the GitHub Action, the hook message and the docs
    install the CLI from this repository's release files. The action runs that file only when its
    signed attestation names this repository's release workflow and the tag. Until the first npm
    release the name could be registered by anybody.
*   Publishing tools are exact devDependencies installed from the lockfile before any token is in
    reach; only the publish step of each job sees its credential.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| Marketplace only | Simplest | Excludes Open VSX users and offline installs |
| Manual local publishing | No CI secrets | Not reproducible; no provenance |
| **Tag-driven CI release with independent jobs (chosen)** | Reproducible; partial credentials still release what they can | More workflow code |

## Consequences

*   Publishing is a one-command action for the owner (`git tag vX.Y.Z && git push --tags`) once
    the secrets exist.

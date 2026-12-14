/**
 * `aegis hook install|uninstall`: a marked block inside `<hooksDir>/pre-commit`.
 *
 * The block is inserted right after the shebang, so it runs even when an
 * existing hook (husky, a team script) ends with `exit 0`, and it is removed
 * without touching anything else. When the CLI is not installed the hook warns
 * and lets the commit through instead of blocking every commit.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { FailOn } from './engine'
import { CLI_INSTALL } from './install'
import { assertResolvesInside, isSymlink, RefusedError } from '../runtime/fsutil'

export const BEGIN = '# >>> aegis pre-commit >>>'
export const END = '# <<< aegis pre-commit <<<'

export type InstallResult = 'created' | 'chained' | 'updated'
export type UninstallResult = 'removed' | 'deleted' | 'absent'

/** Only the `aegis` of the PATH: a file in the repository can come with any branch, and would run on commit. */
function block(failOn: FailOn): string {
  return [
    BEGIN,
    '# Installed by `aegis hook install`; remove with `aegis hook uninstall`.',
    'if command -v aegis >/dev/null 2>&1; then aegis_cli=aegis',
    `else aegis_cli=; echo "aegis: CLI not found (${CLI_INSTALL}); skipping the secret scan" >&2`,
    'fi',
    `if [ -n "$aegis_cli" ]; then "$aegis_cli" scan --staged --fail-on ${failOn} || exit $?; fi`,
    END,
  ].join('\n')
}

function split(body: string): { before: string; after: string } | null {
  const b = body.indexOf(BEGIN)
  const e = body.indexOf(END)
  if (b === -1 && e === -1) return null
  if (b === -1 || e === -1 || e < b || body.indexOf(BEGIN, b + 1) !== -1) {
    throw new RefusedError('pre-commit hook has an unbalanced aegis marker; fix it by hand before re-running')
  }
  const tail = body.slice(e + END.length).replace(/^\r?\n/, '')
  return { before: body.slice(0, b), after: tail }
}

/** A hook path inside the repository (husky's `.husky/`) could be a link to any file. */
function refuseSymlink(file: string): void {
  if (isSymlink(file)) throw new RefusedError(`${file} is a symbolic link; refusing to edit it`)
}

const SHELL_SHEBANG = /^#!\s*(?:\S*\/)?(?:env\s+(?:-S\s+)?)?(?:\S*\/)?(?:sh|bash|dash|ash|zsh|ksh)(?:\s|$)/

/** `confineTo`: the repository and git directories; the hooks directory must resolve inside one of them. */
export function installHook(dir: string, opts: { failOn: FailOn; confineTo?: readonly string[] }): InstallResult {
  const file = path.join(dir, 'pre-commit')
  assertResolvesInside(dir, opts.confineTo ?? [])
  refuseSymlink(file)
  fs.mkdirSync(dir, { recursive: true })
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  let result: InstallResult
  let body: string
  if (existing === null) {
    body = `#!/bin/sh\n${block(opts.failOn)}\n`
    result = 'created'
  } else {
    const parts = split(existing)
    if (parts) {
      body = `${parts.before}${block(opts.failOn)}\n${parts.after}`
      result = 'updated'
    } else {
      const nl = existing.indexOf('\n')
      const hasShebang = existing.startsWith('#!')
      if (hasShebang && !SHELL_SHEBANG.test(existing.split(/\r?\n/, 1)[0])) {
        throw new RefusedError(
          `the existing pre-commit hook is not a shell script (${existing.split(/\r?\n/, 1)[0]}); run "aegis scan --staged --fail-on ${opts.failOn}" from it instead`
        )
      }
      const head = hasShebang ? (nl === -1 ? `${existing}\n` : existing.slice(0, nl + 1)) : '#!/bin/sh\n'
      const rest = hasShebang ? (nl === -1 ? '' : existing.slice(nl + 1)) : existing
      body = `${head}${block(opts.failOn)}\n${rest}`
      result = 'chained'
    }
  }
  fs.writeFileSync(file, body, { mode: 0o755 })
  fs.chmodSync(file, 0o755)
  return result
}

export function uninstallHook(dir: string, opts: { confineTo?: readonly string[] } = {}): UninstallResult {
  const file = path.join(dir, 'pre-commit')
  assertResolvesInside(dir, opts.confineTo ?? [])
  refuseSymlink(file)
  if (!fs.existsSync(file)) return 'absent'
  const parts = split(fs.readFileSync(file, 'utf8'))
  if (!parts) return 'absent'
  const body = parts.before + parts.after
  if (/^(#![^\n]*\n?)?\s*$/.test(body)) {
    fs.rmSync(file)
    return 'deleted'
  }
  fs.writeFileSync(file, body)
  return 'removed'
}

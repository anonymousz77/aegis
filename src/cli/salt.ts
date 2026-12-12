/**
 * Salt for fingerprints when the repository has no baseline (SARIF
 * `partialFingerprints`, JSON output). It must be identical in every clone of
 * a repository, shallow or full and over any transport, so code scanning can
 * match an alert across runs. It is derived from the `origin` address; the salt is
 * therefore not secret, which ADR-0009 already accepts for baseline salts.
 */
import { sha256Hex, utf8 } from '../core/hash'
import { GitError, runGit } from './git'

/** `git@host:Owner/repo.git` and `https://<credentials>@host/owner/repo` both give `host/owner/repo`. */
export function normalizeRemote(url: string): string {
  return url
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^[^@/]*@/, '')
    .replace(/^([^/:]+):(\d+\/)?/, '$1/')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase()
}

export async function fingerprintSalt(root: string | null): Promise<string> {
  let anchor = ''
  if (root !== null) {
    try {
      anchor = normalizeRemote((await runGit(root, ['config', '--get', 'remote.origin.url'])).toString('utf8'))
    } catch (err) {
      if (!(err instanceof GitError)) throw err // no origin: exit code 1
    }
  }
  return sha256Hex(utf8(`aegis-fingerprint-salt-v1:${anchor}`))
}

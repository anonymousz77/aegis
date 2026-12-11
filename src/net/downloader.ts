import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { EgressGuard } from './guard'
import type { ManifestFile, ModelManifest } from './manifest'

/**
 * Atomic, resumable, hash-verified downloads of manifest files (ADR-0008).
 *
 * Bytes are written to `<dest>.part`. An interrupted download resumes with a
 * `Range` request; a server that ignores Range (200 instead of 206) causes a
 * restart from zero. The SHA-256 is computed over the complete file (existing
 * partial bytes + new bytes); only a file whose size and hash both match is
 * renamed into place. A mismatch deletes the partial file.
 */

export class IntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IntegrityError'
  }
}

export interface DownloadProgress {
  file: string
  received: number
  total: number
}

export interface DownloadOptions {
  signal?: AbortSignal
  onProgress?: (p: DownloadProgress) => void
}

async function hashFile(file: string, hash: crypto.Hash): Promise<void> {
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer)
}

async function fileMatches(file: string, expected: ManifestFile): Promise<boolean> {
  try {
    const st = await fs.promises.stat(file)
    if (st.size !== expected.size) return false
    const h = crypto.createHash('sha256')
    await hashFile(file, h)
    return h.digest('hex') === expected.sha256
  } catch {
    return false
  }
}

function parseContentRange(value: string | undefined): { start: number; end: number; total: number } | null {
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value ?? '')
  return m ? { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) } : null
}

export async function downloadFile(
  guard: EgressGuard,
  file: ManifestFile,
  dest: string,
  opts: DownloadOptions = {}
): Promise<void> {
  if (await fileMatches(dest, file)) return
  if (opts.signal?.aborted) throw new Error('download aborted')

  await fs.promises.mkdir(path.dirname(dest), { recursive: true })
  const part = `${dest}.part`

  let start = 0
  try {
    start = (await fs.promises.stat(part)).size
  } catch {
    start = 0
  }
  if (start >= file.size) {
    await fs.promises.rm(part, { force: true })
    start = 0
  }

  const res = await guard.get(file.url, {
    headers: start > 0 ? { Range: `bytes=${start}-` } : {},
    signal: opts.signal,
  })

  if (res.status === 206) {
    const cr = parseContentRange(res.headers['content-range'])
    if (!cr || cr.start !== start || cr.total !== file.size) {
      res.destroy()
      await fs.promises.rm(part, { force: true })
      throw new IntegrityError(`unexpected Content-Range "${res.headers['content-range'] ?? ''}" for ${file.path}`)
    }
  } else if (res.status === 200) {
    start = 0
  } else {
    res.destroy()
    throw new Error(`download of ${file.path} failed: HTTP ${res.status}`)
  }

  const hash = crypto.createHash('sha256')
  if (start > 0) await hashFile(part, hash)

  const fh = await fs.promises.open(part, start > 0 ? 'a' : 'w')
  let received = start
  try {
    for await (const chunk of res.body) {
      if (opts.signal?.aborted) throw new Error('download aborted')
      received += chunk.byteLength
      if (received > file.size) {
        throw new IntegrityError(`${file.path} is larger than the manifest size ${file.size}`)
      }
      hash.update(chunk)
      await fh.write(chunk)
      opts.onProgress?.({ file: file.path, received, total: file.size })
    }
    await fh.sync()
  } catch (err) {
    await fh.close()
    res.destroy()
    if (err instanceof IntegrityError) await fs.promises.rm(part, { force: true })
    throw err
  }
  await fh.close()

  const digest = hash.digest('hex')
  if (received !== file.size || digest !== file.sha256) {
    await fs.promises.rm(part, { force: true })
    throw new IntegrityError(
      `${file.path} failed verification (size ${received}/${file.size}, sha256 ${digest.slice(0, 12)}… expected ${file.sha256.slice(0, 12)}…)`
    )
  }
  await fs.promises.rename(part, dest)
}

function resolveInside(dir: string, rel: string): string {
  const root = path.resolve(dir)
  const target = path.resolve(root, ...rel.split('/'))
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`manifest path ${rel} resolves outside the model directory`)
  }
  return target
}

const inFlight = new Map<string, Promise<void>>()

/**
 * Downloads (or verifies) every file of a model into `dir`. Concurrent callers
 * for the same destination share one download. Returns manifest path → absolute path.
 */
export async function ensureModel(
  guard: EgressGuard,
  model: ModelManifest,
  dir: string,
  opts: DownloadOptions = {}
): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const file of model.files) {
    const dest = resolveInside(dir, file.path)
    let p = inFlight.get(dest)
    if (!p) {
      p = downloadFile(guard, file, dest, opts).finally(() => inFlight.delete(dest))
      inFlight.set(dest, p)
    }
    await p
    out[file.path] = dest
  }
  return out
}

export interface FileStatus {
  path: string
  status: 'ok' | 'missing' | 'corrupt'
}

/** Checks presence, size and SHA-256 of every model file without any network access. */
export async function verifyModel(model: ModelManifest, dir: string): Promise<FileStatus[]> {
  const result: FileStatus[] = []
  for (const file of model.files) {
    const dest = resolveInside(dir, file.path)
    if (!fs.existsSync(dest)) result.push({ path: file.path, status: 'missing' })
    else result.push({ path: file.path, status: (await fileMatches(dest, file)) ? 'ok' : 'corrupt' })
  }
  return result
}

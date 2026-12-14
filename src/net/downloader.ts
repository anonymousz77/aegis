import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { EgressGuard } from './guard'
import type { ManifestFile, ModelManifest } from './manifest'
import { withFileLock } from './lock'

/**
 * Atomic, resumable, hash-verified downloads of manifest files (ADR-0008).
 *
 * Bytes are written to `<dest>.part`. An interrupted download resumes with a
 * `Range` request; a server that ignores Range (200 instead of 206) causes a
 * restart from zero. The SHA-256 is computed over the complete file (existing
 * partial bytes + new bytes); only a file whose size and hash both match is
 * renamed into place. Wrong bytes delete the partial file; a short read keeps
 * it so the next attempt resumes. A lock file serialises writers across
 * processes (several VS Code windows share globalStorage).
 */

export class IntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IntegrityError'
  }
}

export class AbortError extends Error {
  constructor() {
    super('download aborted')
    this.name = 'AbortError'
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

async function sizeOf(file: string): Promise<number> {
  try {
    return (await fs.promises.stat(file)).size
  } catch {
    return 0
  }
}

function parseContentRange(value: string | undefined): { start: number; end: number; total: number } | null {
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value ?? '')
  return m ? { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) } : null
}

async function downloadUnlocked(guard: EgressGuard, file: ManifestFile, dest: string, opts: DownloadOptions): Promise<void> {
  if (await fileMatches(dest, file)) return
  const part = `${dest}.part`

  let start = await sizeOf(part)
  if (start === file.size && (await fileMatches(part, file))) {
    // A previous run verified the bytes but stopped before the rename.
    await fs.promises.rename(part, dest)
    return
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
    opts.onProgress?.({ file: file.path, received, total: file.size })
    for await (const chunk of res.body) {
      if (opts.signal?.aborted) throw new AbortError()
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

  if (received < file.size) {
    // The server closed early. Keep the verified-so-far prefix for a Range resume.
    throw new Error(`download of ${file.path} ended early (${received}/${file.size} bytes); it will resume next time`)
  }
  const digest = hash.digest('hex')
  if (digest !== file.sha256) {
    await fs.promises.rm(part, { force: true })
    throw new IntegrityError(
      `${file.path} failed verification (sha256 ${digest.slice(0, 12)}… expected ${file.sha256.slice(0, 12)}…)`
    )
  }
  await fs.promises.rename(part, dest)
}

export async function downloadFile(
  guard: EgressGuard,
  file: ManifestFile,
  dest: string,
  opts: DownloadOptions = {}
): Promise<void> {
  if (opts.signal?.aborted) throw new AbortError()
  if (await fileMatches(dest, file)) return
  await fs.promises.mkdir(path.dirname(dest), { recursive: true })
  await withFileLock(`${dest}.lock`, () => downloadUnlocked(guard, file, dest, opts), { signal: opts.signal })
}

function resolveInside(dir: string, rel: string): string {
  const root = path.resolve(dir)
  const target = path.resolve(root, ...rel.split('/'))
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`manifest path ${rel} resolves outside the model directory`)
  }
  return target
}

interface Shared {
  promise: Promise<void>
  subscribers: Set<(p: DownloadProgress) => void>
  controller: AbortController
}

const inFlight = new Map<string, Shared>()

/**
 * Joins (or starts) the single in-process download for `dest`. Each caller
 * gets its own progress callbacks and its own cancellation: cancelling one
 * caller detaches only that caller; the transfer stops when no caller is left.
 */
function sharedDownload(guard: EgressGuard, file: ManifestFile, dest: string, opts: DownloadOptions): Promise<void> {
  if (opts.signal?.aborted) return Promise.reject(new AbortError())
  let shared = inFlight.get(dest)
  if (!shared) {
    const controller = new AbortController()
    const subscribers = new Set<(p: DownloadProgress) => void>()
    const promise = downloadFile(guard, file, dest, {
      signal: controller.signal,
      onProgress: (p) => subscribers.forEach((s) => s(p)),
    }).finally(() => {
      if (inFlight.get(dest)?.promise === promise) inFlight.delete(dest)
    })
    shared = { promise, subscribers, controller }
    inFlight.set(dest, shared)
  }
  const s = shared
  const onProgress = opts.onProgress ?? ((): void => undefined)
  s.subscribers.add(onProgress)
  return new Promise<void>((resolve, reject) => {
    const detach = (): void => {
      s.subscribers.delete(onProgress)
      opts.signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      detach()
      if (s.subscribers.size === 0) s.controller.abort()
      reject(new AbortError())
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    s.promise.then(
      () => {
        detach()
        resolve()
      },
      (err: unknown) => {
        detach()
        reject(err)
      }
    )
  })
}

/**
 * Downloads (or verifies) every file of a model into `dir`. Returns manifest
 * path → absolute path.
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
    await sharedDownload(guard, file, dest, opts)
    out[file.path] = dest
  }
  return out
}

/**
 * Installs a model from files that are already on this computer, for machines
 * without internet access. They are found under the names in the manifest, with
 * or without its folders, and pass the same check as a download. Nothing is
 * replaced unless every file passes.
 */
export async function installModel(model: ModelManifest, from: string, dir: string): Promise<void> {
  const copies: Array<{ part: string; dest: string }> = []
  try {
    for (const file of model.files) {
      const candidates = [resolveInside(from, file.path), path.join(from, path.posix.basename(file.path))]
      const source = candidates.find((f) => fs.existsSync(f))
      if (!source) throw new Error(`${path.posix.basename(file.path)} is not in ${from}`)
      // Checked before copying, so that a wrong file of any size is never copied, and again afterwards.
      const dest = resolveInside(dir, file.path)
      const part = `${dest}.${process.pid}.copy`
      copies.push({ part, dest })
      if (!(await fileMatches(source, file))) throw new IntegrityError(`${source} is not the file this version of Aegis expects`)
      await fs.promises.mkdir(path.dirname(dest), { recursive: true })
      await fs.promises.copyFile(source, part)
      if (!(await fileMatches(part, file))) throw new IntegrityError(`${source} changed while it was copied`)
    }
    for (const { part, dest } of copies) await withFileLock(`${dest}.lock`, () => fs.promises.rename(part, dest))
  } finally {
    for (const { part } of copies) await fs.promises.rm(part, { force: true })
  }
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
    let present = true
    try {
      await fs.promises.access(dest)
    } catch {
      present = false
    }
    if (!present) result.push({ path: file.path, status: 'missing' })
    else result.push({ path: file.path, status: (await fileMatches(dest, file)) ? 'ok' : 'corrupt' })
  }
  return result
}

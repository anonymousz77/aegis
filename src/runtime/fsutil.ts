import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'

/** `n` random bytes from the operating system (Node 18 has no global Web Crypto). */
export const nodeRandom = (n: number): Uint8Array => new Uint8Array(randomBytes(n))

/** True when `child` is `parent` or lies below it. */
export const within = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child)
  return rel === '' || !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
}

/** A file Aegis will not touch. The message says why and is meant for the user. */
export class RefusedError extends Error {}

/**
 * When `target` lies (lexically) inside one of `roots`, its nearest existing
 * ancestor must also resolve inside that root: a directory symlinked out of
 * the repository (`.husky -> ~/.config`) must not redirect a write.
 */
export function assertResolvesInside(target: string, roots: readonly string[]): void {
  const abs = path.resolve(target)
  const root = roots.map((r) => path.resolve(r)).find((r) => within(abs, r))
  if (root === undefined) return
  let existing = abs
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing)
  const real = fs.realpathSync(existing)
  if (!within(real, fs.realpathSync(root))) {
    throw new RefusedError(`${target} resolves outside ${root} through a symbolic link; refusing to write`)
  }
}

/** True for an existing device, pipe or socket: renaming a file over it would destroy it. */
function isSpecialFile(file: string): boolean {
  try {
    const st = fs.lstatSync(file)
    return !st.isFile() && !st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * Writes `data` to a new file next to `file` and renames it into place. The
 * rename replaces a symbolic link at `file` rather than following it, so a
 * repository cannot redirect Aegis's writes (baseline, report) to another file.
 * Devices and pipes (`--output /dev/null`) are written to directly.
 */
export function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o644, confineTo: readonly string[] = []): void {
  if (isSpecialFile(file)) {
    fs.writeFileSync(file, data)
    return
  }
  const dir = path.dirname(file)
  assertResolvesInside(dir, confineTo)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    const fd = fs.openSync(tmp, 'wx', mode)
    try {
      fs.writeFileSync(fd, data)
      fs.fsyncSync(fd) // or a power failure could leave the new name with none of the content
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

export function isSymlink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink()
  } catch {
    return false
  }
}

const BINARY_SNIFF_BYTES = 8000

/** git's own rule: a NUL in the first 8,000 bytes. */
export const isBinaryContent = (bytes: Buffer): boolean => bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)

/** Decodes file bytes as UTF-8, or returns null for binary (a NUL in the first 8 KB) and oversized content. */
export function decodeText(bytes: Buffer, maxFileSize: number): string | null {
  if (bytes.length > maxFileSize) return null
  if (isBinaryContent(bytes)) return null
  const text = bytes.toString('utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

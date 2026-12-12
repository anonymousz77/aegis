import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'

/**
 * Writes `data` to a new file next to `file` and renames it into place. The
 * rename replaces a symbolic link at `file` rather than following it, so a
 * repository cannot redirect Aegis's writes (baseline, report) to another file.
 */
export function writeFileAtomic(file: string, data: string, mode = 0o644): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', mode })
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

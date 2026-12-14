/**
 * Packs the search model for computers without internet access:
 *
 *   node scripts/search-model.mjs dist/aegis-search-model.tgz
 *
 * The files are the ones the extension downloads, checked against the same
 * manifest. *Aegis: Install Search Model from Folder…* installs them.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const [out] = process.argv.slice(2)
if (!out) throw new Error('usage: node scripts/search-model.mjs <file.tgz>')
const [model] = JSON.parse(fs.readFileSync(new URL('../src/net/manifest.json', import.meta.url), 'utf8')).models

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-model-'))
try {
  const folder = path.join(temp, 'aegis-search-model')
  fs.mkdirSync(folder)
  for (const file of model.files) {
    const res = await fetch(file.url)
    if (!res.ok) throw new Error(`${file.url}: HTTP ${res.status}`)
    const bytes = Buffer.from(await res.arrayBuffer())
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (sha256 !== file.sha256) throw new Error(`${file.path}: sha256 ${sha256}, the manifest says ${file.sha256}`)
    fs.writeFileSync(path.join(folder, path.posix.basename(file.path)), bytes)
  }
  fs.copyFileSync(new URL('../LICENSES/Apache-2.0.txt', import.meta.url), path.join(folder, 'LICENSE'))
  fs.writeFileSync(
    path.join(folder, 'README.txt'),
    [
      `${model.id}: ${model.description}`,
      `Source: ${model.source}`,
      `License: ${model.license} (see LICENSE). The files are unchanged.`,
      '',
      'To install: unpack this archive, then run "Aegis: Install Search Model from Folder…" in VS Code',
      'and choose the folder this file is in. Aegis checks every file against its own SHA-256 list.',
      '',
    ].join('\n')
  )
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true })
  // Relative paths only: tar on Windows takes `C:` for a host name.
  execFileSync('tar', ['-czf', 'model.tgz', 'aegis-search-model'], { cwd: temp })
  fs.copyFileSync(path.join(temp, 'model.tgz'), out)
  console.log(`${out}  ${(fs.statSync(out).size / 1048576).toFixed(1)} MB`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

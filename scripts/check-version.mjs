/**
 * Fails unless the tag, package.json, cli/package.json, action.yml and CHANGELOG.md
 * name the same version and the stage-2 model is in the repository. With --notes it prints that version's changelog section.
 *
 *   node scripts/check-version.mjs v1.2.3 [--notes]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Body of `## [1.2.3] …` up to the next version heading, or null. */
export function releaseNotes(changelog, version) {
  const lines = changelog.split(/\r?\n/)
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`))
  if (start < 0) return null
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => l.startsWith('## ') || /^\[[^\]]+\]: /.test(l))
  return rest.slice(0, end < 0 ? undefined : end).join('\n').trim()
}

export function versionProblems(tag, root = ROOT) {
  const version = tag.replace(/^v/, '')
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8')
  const found = {
    'package.json': JSON.parse(read('package.json')).version,
    'cli/package.json': JSON.parse(read('cli/package.json')).version,
    'action.yml': /^ {2}version:\r?\n {4}description:.*\r?\n {4}default: '([^']*)'/m.exec(read('action.yml'))?.[1],
  }
  const problems = Object.entries(found)
    .filter(([, v]) => v !== version)
    .map(([file, v]) => `${file} has version ${v ?? '(none)'}, the tag says ${version}`)
  for (const f of ['models/stage2.onnx', 'models/stage2.meta.json']) {
    if (!fs.existsSync(path.join(root, f))) problems.push(`${f} is missing; a release needs the stage-2 model`)
  }
  if (!releaseNotes(read('CHANGELOG.md'), version)) problems.push(`CHANGELOG.md has no section for ${version}`)
  return problems
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [tag, flag] = process.argv.slice(2)
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? '')) throw new Error('usage: check-version.mjs v1.2.3 [--notes]')
  const problems = versionProblems(tag)
  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`)
    process.exit(1)
  }
  if (flag === '--notes') process.stdout.write(`${releaseNotes(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'), tag.slice(1))}\n`)
}

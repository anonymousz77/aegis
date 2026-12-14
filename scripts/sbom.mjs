/**
 * The software bill of materials (CycloneDX) of what the packages really contain.
 *
 *   node scripts/sbom.mjs dist/aegis-sbom.cdx.json
 *
 * `npm sbom` lists every production dependency, also those that only an install script needs and that no
 * package contains. The shipped ones are those inside the bundles and those copied next to them.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { bundles } = createRequire(import.meta.url)('../esbuild.js')

/** Copied as files: the runtimes, by esbuild.js and package-vsix.mjs, and the grammars. */
const COPIED = ['onnxruntime-node', 'onnxruntime-web', 'onnxruntime-common', '@vscode/tree-sitter-wasm']
const SHIPPED = ['extension', 'inferenceWorker', 'searchWorker', 'searchView', 'cli']

/** Names of all packages the shipped files come from. */
export async function shippedPackages() {
  const names = new Set(COPIED)
  for (const key of SHIPPED) {
    if (!bundles[key]) throw new Error(`no bundle called ${key}`)
    const { metafile } = await build({ ...bundles[key], absWorkingDir: ROOT, write: false, metafile: true, logLevel: 'silent' })
    for (const input of Object.keys(metafile.inputs)) {
      const name = /.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(input)?.[1]
      if (name) names.add(name)
    }
  }
  return names
}

/** Leaves only the shipped packages in the output of `npm sbom`. */
export function onlyShipped(sbom, names) {
  const full = (c) => (c.group ? `${c.group}/${c.name}` : c.name)
  const components = sbom.components.filter((c) => names.has(full(c)))
  const found = new Set(components.map(full))
  const missing = [...names].filter((n) => !found.has(n))
  if (missing.length > 0) throw new Error(`shipped, but unknown to npm as a production dependency: ${missing.join(', ')}`)
  const refs = new Set([sbom.metadata.component['bom-ref'], ...components.map((c) => c['bom-ref'])])
  const dependencies = sbom.dependencies.filter((d) => refs.has(d.ref)).map((d) => ({ ...d, dependsOn: (d.dependsOn ?? []).filter((r) => refs.has(r)) }))
  return { ...sbom, components, dependencies }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2]
  if (!out) throw new Error('usage: node scripts/sbom.mjs <file>')
  const npm = process.env.npm_execpath ? [process.execPath, process.env.npm_execpath] : ['npm']
  const json = execFileSync(npm[0], [...npm.slice(1), 'sbom', '--sbom-format', 'cyclonedx', '--omit', 'dev'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64e6 })
  const sbom = onlyShipped(JSON.parse(json), await shippedPackages())
  fs.writeFileSync(out, `${JSON.stringify(sbom, null, 2)}\n`)
  process.stdout.write(`${out}: ${sbom.components.map((c) => `${c.group ? `${c.group}/` : ''}${c.name} ${c.version}`).join(', ')}\n`)
}

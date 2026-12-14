/**
 * Builds one installable VSIX per platform (ADR-0004, ADR-0011).
 *
 *   node scripts/package-vsix.mjs                      # this machine's platform
 *   node scripts/package-vsix.mjs --target linux-x64   # another one
 *   node scripts/package-vsix.mjs --all --out dist
 *
 * Each VSIX holds only its own ONNX Runtime binary plus the WebAssembly build
 * as fallback. They go to out/node_modules, where the bundles' `require` finds
 * them: vsce leaves out a top-level node_modules without `npm install` data.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MODULES = path.join(ROOT, 'node_modules')

/** VS Code target → folder of the native runtime, or null where none exists. */
export const TARGETS = {
  'win32-x64': 'win32/x64',
  'darwin-arm64': 'darwin/arm64',
  'darwin-x64': null,
  'linux-x64': 'linux/x64',
  'linux-arm64': 'linux/arm64',
}

/** Native files Aegis needs: the CPU provider only, so no DirectML or shader compiler. */
const NATIVE_FILES = /^(onnxruntime_binding\.node|onnxruntime\.dll|libonnxruntime\.so\.1|libonnxruntime\.1\.dylib)$/

const copy = (from, to) => {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(from, to)
}

const copyScripts = (pkg, dir, to) => {
  for (const e of fs.readdirSync(path.join(MODULES, pkg, dir), { withFileTypes: true })) {
    if (e.isFile() && e.name.endsWith('.js')) copy(path.join(MODULES, pkg, dir, e.name), path.join(to, pkg, dir, e.name))
  }
}

/** The files of both runtimes for one target, as `out/node_modules` in the staging folder. */
export function stageRuntime(target, to) {
  const native = TARGETS[target]
  const licences = (pkg) => {
    for (const f of fs.readdirSync(path.join(MODULES, pkg))) {
      if (/^(licen[cs]e|third.*notices|package\.json)/i.test(f)) copy(path.join(MODULES, pkg, f), path.join(to, pkg, f))
    }
  }
  licences('onnxruntime-web')
  for (const f of ['ort.node.min.js', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) {
    copy(path.join(MODULES, 'onnxruntime-web', 'dist', f), path.join(to, 'onnxruntime-web', 'dist', f))
  }
  // Both runtimes load their shared API from here.
  licences('onnxruntime-common')
  copyScripts('onnxruntime-common', 'dist/cjs', to)
  copy(
    path.join(MODULES, 'onnxruntime-common', 'dist', 'cjs', 'package.json'),
    path.join(to, 'onnxruntime-common', 'dist', 'cjs', 'package.json')
  )
  if (!native) return
  licences('onnxruntime-node')
  copyScripts('onnxruntime-node', 'dist', to)
  const bin = path.join('bin', 'napi-v6', ...native.split('/'))
  const files = fs.readdirSync(path.join(MODULES, 'onnxruntime-node', bin)).filter((f) => NATIVE_FILES.test(f))
  if (files.length !== 2) throw new Error(`expected a binding and a library for ${target}, found: ${files.join(', ') || 'nothing'}`)
  for (const f of files) copy(path.join(MODULES, 'onnxruntime-node', bin, f), path.join(to, 'onnxruntime-node', bin, f))
}

export function packageTarget(target, outDir) {
  if (!(target in TARGETS)) throw new Error(`unknown target ${target}; use one of ${Object.keys(TARGETS).join(', ')}`)
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), `aegis-${target}-`))
  try {
    // `.vscodeignore` is an allowlist; anything it does not name stays out even if it is copied here.
    for (const f of ['package.json', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'LICENSES', 'CHANGELOG.md', 'SECURITY.md', '.vscodeignore', 'media', 'models']) {
      const from = path.join(ROOT, f)
      if (fs.existsSync(from)) fs.cpSync(from, path.join(stage, f), { recursive: true })
    }
    for (const f of ['extension.js', 'workers', 'webview', 'wasm']) {
      fs.cpSync(path.join(ROOT, 'out', f), path.join(stage, 'out', f), { recursive: true, filter: (s) => !s.endsWith('.map') })
    }
    stageRuntime(target, path.join(stage, 'out', 'node_modules'))
    const manifest = JSON.parse(fs.readFileSync(path.join(stage, 'package.json'), 'utf8'))
    delete manifest.scripts // the build already ran; nothing may run at packaging or install time
    delete manifest.devDependencies
    delete manifest.dependencies
    fs.writeFileSync(path.join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)

    fs.mkdirSync(outDir, { recursive: true })
    const file = path.join(outDir, `aegis-${target}-${manifest.version}.vsix`)
    const vsce = path.join(MODULES, '@vscode', 'vsce', 'vsce')
    execFileSync(process.execPath, [vsce, 'package', '--no-dependencies', '--target', target, '--out', file], {
      cwd: stage,
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    const mb = fs.statSync(file).size / 1e6
    process.stdout.write(`${path.relative(process.cwd(), file)}  ${mb.toFixed(1)} MB\n`)
    if (mb > 60) throw new Error(`${target}: ${mb.toFixed(1)} MB is over the 60 MB budget`)
    return file
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { target: { type: 'string' }, all: { type: 'boolean', default: false }, out: { type: 'string', default: 'dist' } },
  })
  if (!fs.existsSync(path.join(ROOT, 'out', 'extension.js'))) throw new Error('run `npm run build` first')
  const targets = values.all ? Object.keys(TARGETS) : [values.target ?? `${process.platform}-${process.arch}`]
  for (const t of targets) packageTarget(t, path.resolve(values.out))
}

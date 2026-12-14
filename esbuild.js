'use strict'
const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')

/**
 * SHA-256 of the shipped stage-2 model, read from models/stage2.meta.json and
 * compiled into the bundle so the runtime refuses any other model file
 * (ADR-0008). Empty when no model has been exported yet (stage-1 only).
 */
function stage2Sha256() {
  const metaPath = path.join(__dirname, 'models', 'stage2.meta.json')
  if (!fs.existsSync(metaPath)) return ''
  const sha = JSON.parse(fs.readFileSync(metaPath, 'utf8')).sha256
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('models/stage2.meta.json has no valid sha256')
  return sha
}

const cliVersion = JSON.parse(fs.readFileSync(path.join(__dirname, 'cli', 'package.json'), 'utf8')).version

/** Grammars the chunker loads; a test keeps this equal to GRAMMAR_NAMES in src/core/search/chunk.ts. */
const GRAMMARS = ['typescript', 'tsx', 'javascript', 'python', 'go', 'java', 'rust', 'c-sharp', 'cpp', 'ruby', 'php', 'bash']

/** onnxruntime-web files the CLI needs for WASM inference in Node (ADR-0004). */
const ORT_NOTICES = 'onnxruntime-ThirdPartyNotices.txt'
const ORT_WEB_FILES = ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']

/**
 * Copies what the CLI package ships besides its bundle: the licence, and — only
 * when a stage-2 model has been exported — the model plus the WASM runtime.
 * A build without a model removes stale copies, so the package never carries a
 * model its bundle was not compiled against.
 */
async function stageCliAssets() {
  const dist = path.join(__dirname, 'cli', 'dist')
  for (const f of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) fs.copyFileSync(path.join(__dirname, f), path.join(__dirname, 'cli', f))
  fs.mkdirSync(path.join(__dirname, 'cli', 'LICENSES'), { recursive: true })
  fs.copyFileSync(path.join(__dirname, 'LICENSES', ORT_NOTICES), path.join(__dirname, 'cli', 'LICENSES', ORT_NOTICES))
  for (const sub of ['models', 'ort']) fs.rmSync(path.join(dist, sub), { recursive: true, force: true })
  if (!stage2Sha256()) return
  fs.mkdirSync(path.join(dist, 'models'), { recursive: true })
  for (const f of ['stage2.onnx', 'stage2.meta.json']) {
    fs.copyFileSync(path.join(__dirname, 'models', f), path.join(dist, 'models', f))
  }
  const ortDist = path.dirname(require.resolve('onnxruntime-web'))
  fs.mkdirSync(path.join(dist, 'ort'), { recursive: true })
  for (const f of ORT_WEB_FILES) fs.copyFileSync(path.join(ortDist, f), path.join(dist, 'ort', f))
  // The runtime's entry file loads `onnxruntime-common`, which is not next to an installed CLI: put it inside.
  await esbuild.build({
    entryPoints: [path.join(ortDist, 'ort.node.min.js')],
    outfile: path.join(dist, 'ort', 'ort.node.min.js'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: ['node18'],
    minify: true,
  })
}

/** The tree-sitter runtime and the grammars the chunker uses (ADR-0007) go to out/wasm. */
function stageGrammars() {
  const from = path.dirname(require.resolve('@vscode/tree-sitter-wasm/wasm/tree-sitter.js'))
  const to = path.join(__dirname, 'out', 'wasm')
  fs.rmSync(to, { recursive: true, force: true })
  fs.mkdirSync(to, { recursive: true })
  for (const f of ['tree-sitter.js', 'tree-sitter.wasm', ...GRAMMARS.map((g) => `tree-sitter-${g}.wasm`)]) {
    fs.copyFileSync(path.join(from, f), path.join(to, f))
  }
}

/**
 * Bundle definitions shared by the build and by the static egress test
 * (test/egress/static.test.ts), so the test inspects exactly what ships.
 */
const sharedOptions = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: ['node18'], // VS Code 1.85 ships Electron 25 → Node 18.15
  sourcemap: true,
  // Native addons ship their own .node binaries — esbuild can't bundle those,
  // so they must stay external and be resolved from node_modules at runtime.
  external: ['vscode', 'onnxruntime-node', 'onnxruntime-web'],
  define: { __AEGIS_STAGE2_SHA256__: JSON.stringify(stage2Sha256()) },
  logLevel: 'warning',
}

const bundles = {
  extension: {
    ...sharedOptions,
    entryPoints: ['src/extension/extension.ts'],
    outfile: 'out/extension.js',
  },
  inferenceWorker: {
    ...sharedOptions,
    entryPoints: ['src/workers/inference.worker.ts'],
    outfile: 'out/workers/inference.worker.js',
  },
  searchWorker: {
    ...sharedOptions,
    entryPoints: ['src/workers/search.worker.ts'],
    outfile: 'out/workers/search.worker.js',
  },
  // The search view's page script: runs in VS Code's webview sandbox, not in Node.
  searchView: {
    ...sharedOptions,
    entryPoints: ['src/webview/search/main.ts'],
    outfile: 'out/webview/search.js',
    platform: 'browser',
    format: 'iife',
    target: ['chrome114'], // Electron 25
    sourcemap: false,
    external: [],
    define: {},
  },
  featurize: {
    ...sharedOptions,
    entryPoints: ['src/ml/featurize.ts'],
    outfile: 'out/ml/featurize.cjs',
    external: [],
  },
  downloadModel: {
    ...sharedOptions,
    entryPoints: ['src/tools/downloadModel.ts'],
    outfile: 'out/tools/download-model.cjs',
    external: [],
  },
  scanBench: {
    ...sharedOptions,
    entryPoints: ['src/tools/scanBench.ts'],
    outfile: 'out/tools/scan-bench.cjs',
  },
  // Development only: retrieval quality on CodeSearchNet (docs/results/search).
  searchEval: {
    ...sharedOptions,
    entryPoints: ['src/tools/searchEval.ts'],
    outfile: 'out/tools/search-eval.cjs',
  },
  searchBench: {
    ...sharedOptions,
    entryPoints: ['src/tools/searchBench.ts'],
    outfile: 'out/tools/search-bench.cjs',
  },
  // The npm package `aegis-secretscan`: core bundled in, zero runtime dependencies (ADR-0014).
  cli: {
    ...sharedOptions,
    entryPoints: ['src/cli/bin.ts'],
    outfile: 'cli/dist/aegis.cjs',
    // Referenced only by the extension's default loader; the CLI injects its own (src/cli/stage2.ts).
    external: ['onnxruntime-node', 'onnxruntime-web'],
    sourcemap: false,
    banner: { js: '#!/usr/bin/env node' },
    define: { ...sharedOptions.define, __AEGIS_CLI_VERSION__: JSON.stringify(cliVersion) },
  },
}

async function main() {
  const configs = Object.values(bundles)
  if (process.argv.includes('--watch')) {
    for (const cfg of configs) {
      const ctx = await esbuild.context(cfg)
      await ctx.watch()
    }
    return
  }
  await Promise.all(configs.map((cfg) => esbuild.build(cfg)))
  await stageCliAssets()
  stageGrammars()
}

module.exports = { bundles, sharedOptions, GRAMMARS }

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(String(err && err.stack ? err.stack : err) + '\n')
    process.exit(1)
  })
}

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

/**
 * Bundle definitions shared by the build and by the static egress test
 * (test/egress/static.test.ts), so the test inspects exactly what ships.
 */
const sharedOptions = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: ['node18'], // VS Code 1.85 ships Electron 27 → Node 18.18.x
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
}

module.exports = { bundles, sharedOptions }

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(String(err && err.stack ? err.stack : err) + '\n')
    process.exit(1)
  })
}

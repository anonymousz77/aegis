'use strict'
const esbuild = require('esbuild')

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
  external: ['vscode', 'onnxruntime-node'],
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

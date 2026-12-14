/**
 * Runs the real native ONNX Runtime the way the extension does, on the main thread and
 * in a worker. CI runs it under strace and fails on any attempt to reach the network.
 * With `--control` it loads the runtime directly, telemetry on: that run must show
 * attempts, otherwise the check would prove nothing.
 */
const path = require('node:path')
const { Worker, isMainThread, workerData } = require('node:worker_threads')

const root = path.resolve(__dirname, '../..')
const control = isMainThread ? process.argv.includes('--control') : workerData.control

async function run() {
  let ort
  if (control) ort = require(path.join(root, 'node_modules/onnxruntime-node'))
  else {
    const { outputFiles } = require('esbuild').buildSync({
      entryPoints: [path.join(root, 'src/runtime/stage2Loader.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['onnxruntime-node', 'onnxruntime-web'],
      write: false,
    })
    const module = { exports: {} }
    new Function('module', 'exports', 'require', outputFiles[0].text)(module, module.exports, require)
    ort = module.exports.defaultLoadModule('native')
  }
  const session = await ort.InferenceSession.create(path.join(root, 'models/stage2.onnx'))
  const columns = require(path.join(root, 'models/stage2.meta.json')).feature_names.length
  await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', new Float32Array(columns), [1, columns]) })
  console.log(`${isMainThread ? 'main thread' : 'worker'}: the native runtime scored a row`)
}

async function main() {
  await run()
  if (!isMainThread) return
  await new Promise((resolve, reject) => {
    new Worker(__filename, { workerData: { control } }).on('error', reject).on('exit', (code) => (code ? reject(new Error(`exit ${code}`)) : resolve()))
  })
  await new Promise((resolve) => setTimeout(resolve, 15_000)) // events are uploaded in batches
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})

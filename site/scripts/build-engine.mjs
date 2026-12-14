/**
 * Builds what the demo loads, into public/engine/, and the cards that are
 * already decided when the page arrives, into src/data/sorted.json.
 *
 * The model is ../models/stage2.onnx, the file the extension ships. Its SHA-256
 * must match its metadata. Without a model the site says that stage 1 decided.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { SAMPLES } from '../src/data/samples.mjs'

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(SITE, 'public', 'engine')
const MODELS = process.env.AEGIS_SITE_MODEL_DIR ?? path.join(SITE, '..', 'models')
const require = createRequire(import.meta.url)

function readModel() {
  const file = path.join(MODELS, 'stage2.onnx')
  if (!fs.existsSync(file)) return { data: null, meta: null }
  const data = fs.readFileSync(file)
  const meta = JSON.parse(fs.readFileSync(path.join(MODELS, 'stage2.meta.json'), 'utf8'))
  const sha = createHash('sha256').update(data).digest('hex')
  if (sha !== meta.sha256) throw new Error(`stage2.onnx has SHA-256 ${sha}, its metadata says ${meta.sha256}`)
  return { data, meta }
}

const { data, meta } = readModel()
fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })

const shared = { bundle: true, absWorkingDir: SITE, logLevel: 'warning', legalComments: 'none' }
await build({
  ...shared,
  entryPoints: ['src/engine/browser.ts'],
  outfile: path.join(OUT, 'detector.js'),
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  nodePaths: [path.join(SITE, 'node_modules')],
})
const wasm = fs.readFileSync(path.join(path.dirname(require.resolve('onnxruntime-web')), 'ort-wasm-simd-threaded.wasm'))
fs.writeFileSync(path.join(OUT, 'runtime.js'), `export const data = "${wasm.toString('base64')}"\n`)
fs.writeFileSync(
  path.join(OUT, 'model.js'),
  `export const meta = ${JSON.stringify(meta)}\nexport const data = ${data ? `"${data.toString('base64')}"` : 'null'}\n`
)

// The same decision code in Node, for the samples shown before anything is loaded.
const nodeBundle = path.join(SITE, 'node_modules', '.cache', 'aegis', 'engine.mjs')
await build({ ...shared, entryPoints: ['src/engine/node.ts'], outfile: nodeBundle, format: 'esm', platform: 'node', external: ['onnxruntime-web'] })
const { modelFrom, sortText, POSITIONS } = await import(pathToFileURL(nodeBundle).href)
const model = await modelFrom(data, meta)
const samples = {}
for (const [id, s] of Object.entries(SAMPLES)) samples[id] = { ...s, ...(await sortText(s.text, s.path, model)) }
fs.writeFileSync(
  path.join(SITE, 'src', 'data', 'sorted.json'),
  `${JSON.stringify({ positions: POSITIONS, model: meta && { sha256: meta.sha256, bytes: data.length, threshold: meta.threshold }, samples }, null, 1)}\n`
)
for (const [id, s] of Object.entries(samples)) {
  process.stdout.write(`${id}: ${s.cards.length} strings, ${s.cards.filter((c) => c.falls).length} credentials (${s.withModel ? 'stage 2' : 'stage 1 only'})\n`)
}
process.exit(0) // ONNX Runtime keeps the event loop alive

'use strict'
/**
 * Runs inside VS Code against the installed VSIX (see run.mjs). Plain
 * assertions: the extension host only reports the first thrown error.
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vscode = require('vscode')

const EXTENSION = 'aegis-dev.aegis'
const ACTIVATION_BUDGET_MS = 200

async function until(what, probe, ms = 60_000, state = () => '') {
  const end = Date.now() + ms
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out waiting for ${what} ${state()}`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

function find(dir, name) {
  for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
    const full = path.join(dir, e.name)
    const hit = e.isDirectory() ? find(full, name) : e.name === name ? full : null
    if (hit) return hit
  }
  return null
}

exports.run = async () => {
  const userData = process.env.AEGIS_E2E_USER_DATA
  const expectNative = process.env.AEGIS_E2E_NATIVE === '1'
  const folder = vscode.workspace.workspaceFolders[0].uri.fsPath
  const step = (m) => console.log(`[e2e] ${m}`)

  const extension = vscode.extensions.getExtension(EXTENSION)
  assert.ok(extension, 'the VSIX is not installed')
  assert.ok(!extension.extensionPath.startsWith(path.resolve(__dirname, '../..')), 'the checkout is running, not the installed VSIX')
  const api = await extension.activate()
  step(`activated in ${api.activationMs.toFixed(1)} ms`)
  assert.ok(api.activationMs < ACTIVATION_BUDGET_MS, `activation took ${api.activationMs.toFixed(0)} ms, budget ${ACTIVATION_BUDGET_MS} ms`)

  // Detection on open, and no finding on the harmless file.
  const leak = await vscode.workspace.openTextDocument(path.join(folder, 'leak.py'))
  await vscode.window.showTextDocument(leak)
  const found = await until('a diagnostic', () => {
    const d = vscode.languages.getDiagnostics(leak.uri).filter((x) => x.source === 'Aegis')
    return d.length > 0 ? d : null
  })
  assert.equal(found[0].range.start.line, 2)
  const secret = leak.getText(found[0].range)
  for (const d of found) assert.ok(!d.message.includes(secret), 'the message shows the secret')
  step(`diagnostic: ${found[0].message}`)
  const actions = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', leak.uri, found[0].range)
  assert.ok(actions.some((a) => /environment variable/i.test(a.title)), `no quick fix among: ${actions.map((a) => a.title).join(', ')}`)
  assert.equal(api.guard.stats().allowed, 0, 'secret detection made a network request')

  // The pinned model, through the extension's own verified downloader.
  await vscode.commands.executeCommand('aegis.downloadModels')
  assert.ok(find(path.join(userData, 'User', 'globalStorage'), 'model_int8.onnx'), 'the model was not installed')
  const requests = api.guard.stats().allowed
  step(`search model installed, ${requests} requests`)

  // Opening the view indexes the folder; the index holds the code and not the credential.
  await vscode.commands.executeCommand('aegis.semanticSearch')
  const storage = path.join(userData, 'User', 'workspaceStorage')
  const manifest = await until('the search index', () => find(storage, 'manifest.json'), 120_000, () => JSON.stringify(api.search.state))
  const index = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  assert.ok('src/retry.ts' in index.files, `indexed: ${Object.keys(index.files).join(', ')}`)
  assert.ok(index.files['src/retry.ts'][3].some((row) => row[3] === 'retryWithBackoff'), 'the parser did not find the function')
  for (const f of fs.readdirSync(path.dirname(manifest))) {
    assert.ok(!fs.readFileSync(path.join(path.dirname(manifest), f)).includes(secret.toLowerCase()), `${f} contains the credential`)
  }
  step(`indexed ${Object.keys(index.files).length} files`)

  // A question finds the function that is named differently.
  const best = async (query) => (await api.search.search(query))[0]
  assert.equal((await best('try a request again when it fails'))?.file, 'src/retry.ts')

  // A saved change is found without a rebuild. The index on disk follows minutes later.
  fs.writeFileSync(path.join(folder, 'src', 'added.ts'), 'export function parseInvoice(text: string) {\n  return JSON.parse(text)\n}\n')
  await until('the new file in the search results', async () => (await best('parse an invoice'))?.file === 'src/added.ts')
  step('a new file is found')
  assert.equal(api.guard.stats().allowed, requests, 'indexing made a network request')
  assert.equal(api.guard.stats().blocked, 0)

  const log = fs.readFileSync(find(path.join(userData, 'logs'), 'Aegis.log'), 'utf8')
  assert.ok(!log.includes(secret), 'the log contains the secret')
  assert.equal(/WebAssembly/.test(log), !expectNative, `wrong ONNX Runtime backend for this platform:\n${log}`)
  // A build from a checkout without the trained model says so once and keeps the stage-1
  // decisions. Releases always have it: scripts/check-version.mjs refuses a tag without one.
  const hasModel = fs.existsSync(path.join(extension.extensionPath, 'models', 'stage2.onnx'))
  const errors = log.split(/\r?\n/).filter((l) => l.includes('[error]'))
  if (hasModel) {
    assert.deepEqual(errors, [])
    assert.match(log, /stage-2 model ready/)
  } else {
    assert.equal(errors.length, 1, `errors in the log:\n${log}`)
    assert.match(errors[0], /this build was made without a stage-2 model$/)
  }
  step(hasModel ? 'the stage-2 model decided' : 'no stage-2 model in this package')
  step('done')
}

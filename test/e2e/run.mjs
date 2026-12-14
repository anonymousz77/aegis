/**
 * Installs a packaged VSIX into a clean VS Code and runs suite.cjs in it.
 *
 *   node test/e2e/run.mjs [dist/aegis-linux-x64-1.0.1.vsix] [--vscode 1.85.0]
 *
 * Without a file it takes the one `npm run package` wrote for this computer.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { downloadAndUnzipVSCode, runTests, runVSCodeCommand } from '@vscode/test-electron'

const here = path.dirname(fileURLToPath(import.meta.url))
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { vscode: { type: 'string', default: 'stable' }, cache: { type: 'string', default: path.resolve('.vscode-test') } },
})
const { version } = JSON.parse(fs.readFileSync(path.join(here, '../../package.json'), 'utf8'))
const vsix = path.resolve(positionals[0] ?? path.join(here, '../../dist', `aegis-${process.platform}-${process.arch}-${version}.vsix`))
if (!fs.existsSync(vsix)) throw new Error(`${vsix} does not exist; \`npm run package\` builds it`)

// A short path: VS Code puts a socket into the user data folder on macOS and Linux.
const temp = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'aegis-'))
const userData = path.join(temp, 'data')
const extensions = path.join(temp, 'ext')
const workspace = path.join(temp, 'ws')
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(workspace, rel)), { recursive: true })
  fs.writeFileSync(path.join(workspace, rel), text)
}
write('src/retry.ts', 'export async function retryWithBackoff(send: () => Promise<Response>) {\n  for (let i = 0; i < 5; i++) {\n    const res = await send()\n    if (res.ok) return res\n  }\n}\n')
write('README.md', '# Example\n\nNothing secret here.\n')
// Built from parts so that this file never holds anything shaped like a credential.
write('leak.py', `import os\n\naws_access_key_id = "${['AKIA', 'Z7Q2M4XK', '6P3LT6WB'].join('')}"\n`)
execFileSync('git', ['init', '-q'], { cwd: workspace })
fs.mkdirSync(path.join(userData, 'User'), { recursive: true })
fs.writeFileSync(
  path.join(userData, 'User', 'settings.json'),
  JSON.stringify({ 'aegis.search.askBeforeDownload': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'security.workspace.trust.enabled': false, 'extensions.autoUpdate': false })
)

const dirs = [`--user-data-dir=${userData}`, `--extensions-dir=${extensions}`]
let failed = true
try {
  const vscodeExecutablePath = await downloadAndUnzipVSCode({ version: values.vscode, cachePath: values.cache })
  await runVSCodeCommand(['--install-extension', vsix, '--force', ...dirs], { version: values.vscode, cachePath: values.cache })
  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: path.join(here, 'host'),
    extensionTestsPath: path.join(here, 'suite.cjs'),
    extensionTestsEnv: {
      AEGIS_E2E_USER_DATA: userData,
      // ONNX Runtime has no native build for Intel Macs (ADR-0004).
      AEGIS_E2E_NATIVE: process.platform === 'darwin' && process.arch === 'x64' ? '0' : '1',
    },
    launchArgs: [workspace, ...dirs, '--disable-gpu', '--skip-welcome', '--skip-release-notes', '--disable-updates'],
  })
  failed = false
} finally {
  if (failed) {
    for (const f of fs.existsSync(path.join(userData, 'logs')) ? fs.readdirSync(path.join(userData, 'logs'), { recursive: true }) : []) {
      if (String(f).endsWith('Aegis.log')) process.stdout.write(fs.readFileSync(path.join(userData, 'logs', String(f)), 'utf8'))
    }
  }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}

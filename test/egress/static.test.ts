import { describe, expect, it } from 'vitest'
import * as esbuild from 'esbuild'
import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * Static half of the privacy guarantee (ADR-0008): bundle every shipped entry
 * point exactly as the build does, then check that no module other than
 * src/net/** imports a Node network builtin or references a browser network
 * API. A new dependency or a careless `fetch` fails this test.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { bundles } = require('../../esbuild.js') as { bundles: Record<string, esbuild.BuildOptions> }

const ROOT = path.resolve(__dirname, '../..')
const NETWORK_BUILTINS = new Set(
  ['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'undici', 'dns/promises'].flatMap((m) => [m, `node:${m}`])
)
const NETWORK_TOKENS: Array<[string, RegExp]> = [
  ['fetch(', /(?<![\w$.])fetch\s*\(/],
  ['global fetch', /\b(?:globalThis|window|self|global)\s*\.\s*fetch\b/],
  ['indexed fetch', /\[\s*['"`]fetch['"`]\s*\]/],
  ['WebSocket', /\bnew\s+WebSocket\s*\(/],
  ['XMLHttpRequest', /\bXMLHttpRequest\b/],
  ['sendBeacon', /\bsendBeacon\s*\(/],
  ['EventSource', /\bnew\s+EventSource\s*\(/],
]

function isAllowedNetworkModule(input: string): boolean {
  return input.replace(/\\/g, '/').startsWith('src/net/')
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1')
}

async function analyse(name: string, options: esbuild.BuildOptions): Promise<string[]> {
  const result = await esbuild.build({
    ...options,
    absWorkingDir: ROOT,
    write: false,
    metafile: true,
    sourcemap: false,
    logLevel: 'silent',
  })
  const violations: string[] = []
  for (const [input, info] of Object.entries(result.metafile.inputs)) {
    if (isAllowedNetworkModule(input)) continue
    for (const imp of info.imports) {
      if (NETWORK_BUILTINS.has(imp.path)) violations.push(`${name}: ${input} imports ${imp.path}`)
    }
    const file = path.resolve(ROOT, input)
    if (!fs.existsSync(file) || !/\.(c|m)?[jt]sx?$/.test(file)) continue
    const source = stripComments(fs.readFileSync(file, 'utf-8'))
    for (const [label, re] of NETWORK_TOKENS) {
      if (re.test(source)) violations.push(`${name}: ${input} references ${label}`)
    }
  }
  return violations
}

describe('egress — static analysis of shipped bundles', () => {
  for (const [name, options] of Object.entries(bundles)) {
    it(`${name}: only src/net/** touches the network`, async () => {
      expect(await analyse(name, options)).toEqual([])
    }, 60_000)
  }

  it('the native ONNX Runtime JS wrapper has no network imports', () => {
    const dir = path.join(ROOT, 'node_modules/onnxruntime-node/dist')
    const offenders: string[] = []
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf-8')
      for (const mod of NETWORK_BUILTINS) {
        if (src.includes(`require("${mod}")`) || src.includes(`require('${mod}')`)) offenders.push(`${f}: ${mod}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('detects a violation (self-test of the analyser)', async () => {
    const tmp = path.join(ROOT, '.vitest-tmp')
    fs.mkdirSync(tmp, { recursive: true })
    const entry = path.join(tmp, 'leaky.ts')
    fs.writeFileSync(
      entry,
      "import * as https from 'node:https'\nexport const x = () => { https.get('https://x'); return fetch('https://y') }\n" +
        "export const y = () => globalThis.fetch('https://z')\nexport const z = () => (self as any)['fetch']('https://w')\n"
    )
    try {
      const v = await analyse('selftest', {
        bundle: true,
        platform: 'node',
        format: 'cjs',
        entryPoints: [entry],
        outfile: path.join(tmp, 'leaky.js'),
      })
      expect(v.some((s) => s.includes('imports node:https'))).toBe(true)
      expect(v.some((s) => s.includes('references fetch('))).toBe(true)
      expect(v.some((s) => s.includes('references global fetch'))).toBe(true)
      expect(v.some((s) => s.includes('references indexed fetch'))).toBe(true)
    } finally {
      fs.rmSync(entry, { force: true })
    }
  })
})

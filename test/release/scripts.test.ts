import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error plain JavaScript without type declarations
import { releaseNotes, versionProblems } from '../../scripts/check-version.mjs'
// @ts-expect-error plain JavaScript without type declarations
import { stageRuntime, TARGETS } from '../../scripts/package-vsix.mjs'

const made: string[] = []
const temp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-release-'))
  made.push(d)
  return d
}
afterEach(() => made.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const CHANGELOG = `# Changelog\n\n## [Unreleased]\n\n## [1.2.0] - 2027-01-02\n\n### Added\n\n- Search.\n\n## [1.1.0]\n\n- Old.\n\n[1.2.0]: https://example.com\n`

describe('release version check', () => {
  it('takes one version out of the changelog', () => {
    expect(releaseNotes(CHANGELOG, '1.2.0')).toBe('### Added\n\n- Search.')
    expect(releaseNotes(CHANGELOG, '1.1.0')).toBe('- Old.')
    expect(releaseNotes(CHANGELOG, '9.9.9')).toBeNull()
  })

  it('names every file that disagrees with the tag', () => {
    const root = temp()
    fs.mkdirSync(path.join(root, 'cli'))
    fs.writeFileSync(path.join(root, 'package.json'), '{"version":"1.2.0"}')
    fs.writeFileSync(path.join(root, 'cli', 'package.json'), '{"version":"1.1.0"}')
    fs.writeFileSync(path.join(root, 'action.yml'), "inputs:\n  version:\n    description: x\n    default: '1.2.0'\n")
    fs.writeFileSync(path.join(root, 'CHANGELOG.md'), CHANGELOG)
    expect(versionProblems('v1.2.0', root)).toEqual(['cli/package.json has version 1.1.0, the tag says 1.2.0'])
    expect(versionProblems('v1.3.0', root)).toHaveLength(4)
  })

  it('keeps the versions of this repository equal', () => {
    const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string }
    expect(versionProblems(`v${version}`).filter((p: string) => !p.startsWith('CHANGELOG'))).toEqual([])
  })
})

describe('platform packages', () => {
  it.each(Object.keys(TARGETS as object))('%s gets its own runtime and the WebAssembly fallback, nothing else', (target) => {
    const dir = temp()
    stageRuntime(target, dir)
    const files = (fs.readdirSync(dir, { recursive: true }) as string[]).map((f) => f.replaceAll('\\', '/'))
    const native = (TARGETS as Record<string, string | null>)[target]
    expect(files).toContain('onnxruntime-web/dist/ort-wasm-simd-threaded.wasm')
    expect(files.filter((f) => f.endsWith('.node'))).toEqual(
      native ? [`onnxruntime-node/bin/napi-v6/${native}/onnxruntime_binding.node`] : []
    )
    expect(files.some((f) => /directml|dxcompiler/i.test(f))).toBe(false)
  })

  it.runIf(`${process.platform}-${process.arch}` in (TARGETS as object))('this platform can load what was staged', () => {
    const target = `${process.platform}-${process.arch}`
    const dir = path.join(temp(), 'node_modules')
    stageRuntime(target, dir)
    // Loaded in a child process: a loaded native library cannot be deleted on Windows.
    const script = `const o = require(${JSON.stringify(path.join(dir, (TARGETS as Record<string, string | null>)[target] ? 'onnxruntime-node' : 'onnxruntime-web'))}); if (!o.InferenceSession) process.exit(3)`
    expect(() => execFileSync(process.execPath, ['-e', script])).not.toThrow()
  })
})

describe('installing the command line', () => {
  it('never points at the registry name, which somebody else could own', () => {
    for (const file of ['action.yml', '.pre-commit-hooks.yaml', 'cli/README.md', 'README.md', 'src/cli/hook.ts', 'src/extension/workflow.ts']) {
      expect(fs.readFileSync(file, 'utf8'), file).not.toMatch(/(npx|npm (i|install)( -g)?|registry\S*) [^\n]*"?aegis-secretscan(?!\.tgz)/)
    }
  })

  it('the action refuses a release file that does not match its checksum', () => {
    const script = /node -e '([\s\S]*?)'/.exec(fs.readFileSync('action.yml', 'utf8'))?.[1] as string
    const cwd = temp()
    fs.writeFileSync(path.join(cwd, 'aegis-secretscan.tgz'), 'release file')
    const sum = createHash('sha256').update('release file').digest('hex')
    const run = (sums: string): number | null => {
      fs.writeFileSync(path.join(cwd, 'SHA256SUMS'), sums)
      return spawnSync(process.execPath, ['-e', script], { cwd }).status
    }
    expect(run(`${'0'.repeat(64)}  other.vsix\n${sum}  aegis-secretscan.tgz\n`)).toBe(0)
    expect(run(`${'0'.repeat(64)}  aegis-secretscan.tgz\n`)).toBe(2)
    expect(run('')).toBe(2)
  })
})

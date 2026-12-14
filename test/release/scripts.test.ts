import { execFileSync, spawnSync } from 'node:child_process'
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
    fs.mkdirSync(path.join(root, 'models'))
    for (const f of ['stage2.onnx', 'stage2.meta.json']) fs.writeFileSync(path.join(root, 'models', f), '')
    expect(versionProblems('v1.2.0', root)).toEqual(['cli/package.json has version 1.1.0, the tag says 1.2.0'])
    expect(versionProblems('v1.3.0', root)).toHaveLength(4)
    fs.rmSync(path.join(root, 'models', 'stage2.onnx'))
    expect(versionProblems('v1.2.0', root)).toContain('models/stage2.onnx is missing; a release needs the stage-2 model')
  })

  it('keeps the versions of this repository equal', () => {
    const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string }
    expect(versionProblems(`v${version}`).filter((p: string) => p.includes('has version'))).toEqual([])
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

  it('a package without a native runtime runs a model in a worker thread', () => {
    const dir = path.join(temp(), 'node_modules')
    stageRuntime('darwin-x64', dir)
    const worker = `
      const { parentPort } = require('node:worker_threads')
      const ort = require(${JSON.stringify(path.join(dir, 'onnxruntime-web'))})
      ort.env.wasm.numThreads = 1
      ort.env.wasm.proxy = false
      ort.InferenceSession.create(new Uint8Array(require('node:fs').readFileSync(${JSON.stringify(path.resolve('test/fixtures/stage2/tiny.onnx'))})))
        .then((s) => parentPort.postMessage(s.inputNames.join()))`
    const main = `
      const { Worker } = require('node:worker_threads')
      new Worker(${JSON.stringify(worker)}, { eval: true }).on('message', (m) => { console.log(m); process.exit(0) })`
    const r = spawnSync(process.execPath, ['-e', main], { encoding: 'utf8', timeout: 30_000 })
    expect(r.stderr).toBe('')
    expect(r.stdout.trim()).toBe('input')
  }, 40_000)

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

  it('the action runs the release file only when its attestation is valid', () => {
    const action = fs.readFileSync('action.yml', 'utf8')
    const steps = action.split(/\n {4}(?=- name: |# Only)/)
    const step = (name: string): string => steps.find((s) => s.startsWith(`- name: ${name}`)) as string
    const script = (name: string): string => (/\n {6}run: \|\n([\s\S]*)/.exec(step(name))?.[1] as string).replace(/^ {8}/gm, '')
    expect(step('Get Aegis')).toContain('GH_TOKEN')
    expect(step('Run Aegis'), 'the scanner must not see the token').not.toMatch(/token/i)
    const dir = temp()
    const posix = (p: string): string => p.replaceAll('\\', '/')
    // A release whose CLI leaves a trace when it runs, and a `gh` that answers like the real one.
    fs.mkdirSync(path.join(dir, 'package', 'dist'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'package', 'dist', 'aegis.cjs'), "require('node:fs').writeFileSync('ran', process.argv.slice(2).join(' '))")
    expect(spawnSync('tar', ['-czf', 'release.tgz', 'package'], { cwd: dir }).status).toBe(0)
    const run = (attestation: number): { status: number | null; ran: string | null; calls: string } => {
      const cwd = temp()
      fs.writeFileSync(
        path.join(cwd, 'prelude.sh'),
        `gh() {
          echo "$*" >> calls
          case "$1 $2" in
            'release view') echo v1.2.3 ;;
            'release download') cp '${posix(dir)}/release.tgz' "\${@: -1}/aegis-secretscan.tgz" ;;
            'attestation verify') return ${attestation} ;;
          esac
        }\n`
      )
      const bash = (name: string, env: Record<string, string>): ReturnType<typeof spawnSync> =>
        spawnSync('bash', ['-c', `source ./prelude.sh\n${script(name)}`], {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, RUNNER_TEMP: '.', GITHUB_OUTPUT: 'output', ...env },
        })
      let r = bash('Get Aegis', { AEGIS_VERSION: 'latest' })
      if (r.status === 0) {
        const cli = /^cli=(.*)$/m.exec(fs.readFileSync(path.join(cwd, 'output'), 'utf8'))?.[1] as string
        r = bash('Run Aegis', { AEGIS_CLI: cli, AEGIS_SARIF: 'a.sarif', AEGIS_FAIL_ON: 'high', AEGIS_MODE: 'files', AEGIS_PATH: '.', AEGIS_SINCE: '', AEGIS_BASELINE: '', AEGIS_MAX_FILE_SIZE: '4096' })
      }
      const ran = path.join(cwd, 'ran')
      return { status: r.status, ran: fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : null, calls: fs.readFileSync(path.join(cwd, 'calls'), 'utf8') }
    }
    const good = run(0)
    expect(good).toMatchObject({ status: 0, ran: 'scan --format sarif --output a.sarif --fail-on high --max-file-size 4096 -- .' })
    expect(good.calls).toContain('--signer-workflow anonymousz77/aegis/.github/workflows/release.yml --source-ref refs/tags/v1.2.3')
    expect(run(1)).toMatchObject({ status: 2, ran: null })
  })
})

describe('what a tag has to pass', () => {
  const workflow = (name: string): string => fs.readFileSync(`.github/workflows/${name}`, 'utf8')

  it('every check of a pull request runs before anything is published', () => {
    const release = workflow('release.yml')
    expect(release).toMatch(/\n {2}ci:\n {4}needs: check\n[\s\S]*?uses: \.\/\.github\/workflows\/ci\.yml/)
    expect(release).toMatch(/\n {2}github:\n {4}needs: ci\n/)
    expect(workflow('ci.yml')).toContain('workflow_call:')
    expect(workflow('ci.yml')).toContain('uses: ./.github/workflows/package.yml')
    for (const job of ['marketplace', 'open-vsx', 'npm']) expect(release, job).toMatch(new RegExp(`\\n {2}${job}:\\n {4}needs: github\\n`))
  })
})

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vscode from 'vscode'
import { FULL_SCAN_BYTES, fullCoverage, MAX_SCAN_BYTES } from '../../src/core/coverage'
import { createMockTextDocument, resetMockConfig, workspace } from '../__mocks__/vscode'
import { ConfigService } from '../../src/extension/config'
import { SecretsDiagnosticProvider } from '../../src/extension/diagnostics/provider'
import { installPreCommitHook, moveToEnv, scanGitHistory, scanSummary, scanWorkspace, suppressionRootFor } from '../../src/extension/workflow'
import { FAKE_AWS_KEY } from '../helpers/fakeSecrets'

const KEY = ['sk', '_live_', 'Q'.repeat(24)].join('')

let root: string
beforeEach(() => {
  resetMockConfig()
  vi.clearAllMocks()
  fs.mkdirSync(path.join(process.cwd(), '.vitest-tmp'), { recursive: true })
  root = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'wf-')))
  workspace.getWorkspaceFolder.mockImplementation((uri) =>
    uri.fsPath.startsWith(root) ? { uri: vscode.Uri.file(root), name: 'w', index: 0 } : undefined
  )
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

type Edits = { edits: Array<{ kind: string; range?: vscode.Range; position?: vscode.Position; text: string }> }
const lastEdit = (): Edits => workspace.applyEdit.mock.calls.at(-1)![0] as unknown as Edits

describe('moveToEnv', () => {
  it('replaces the literal with process.env.NAME, writes .env and ignores it', async () => {
    // Its own repository: the enclosing checkout already ignores .vitest-tmp.
    execFileSync('git', ['init', '-q'], { cwd: root })
    const file = path.join(root, 'src', 'pay.ts')
    const text = `const stripeKey = "${KEY}"\n`
    const doc = createMockTextDocument(text, file)
    const start = text.indexOf(KEY)
    const r = await moveToEnv(doc, start, start + KEY.length)
    expect(r).toEqual({ name: 'STRIPE_KEY', gitignoreUpdated: true })
    const edit = lastEdit().edits[0]
    expect(edit.text).toBe('process.env.STRIPE_KEY')
    expect(edit.range).toEqual(new vscode.Range(doc.positionAt(start - 1), doc.positionAt(start + KEY.length + 1)))
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe(`STRIPE_KEY=${KEY}\n`)
    expect(fs.readFileSync(path.join(root, '.gitignore'), 'utf8')).toBe('.env\n')
    if (process.platform !== 'win32') expect(fs.statSync(path.join(root, '.env')).mode & 0o777).toBe(0o600)
  })

  it('reuses an existing variable holding the same value and adds "import os" for Python', async () => {
    fs.writeFileSync(path.join(root, '.env'), `PAY_KEY=${KEY}\n`)
    fs.writeFileSync(path.join(root, '.gitignore'), '.env\n')
    const text = `#!/usr/bin/env python\nkey = '${KEY}'\n`
    const doc = createMockTextDocument(text, path.join(root, 'app.py'), 1, 'python')
    const start = text.indexOf(KEY)
    const r = await moveToEnv(doc, start, start + KEY.length)
    expect(r).toEqual({ name: 'PAY_KEY', gitignoreUpdated: false })
    const edits = lastEdit().edits
    expect(edits[0].text).toBe('os.environ["PAY_KEY"]')
    expect(edits[1]).toMatchObject({ kind: 'insert', position: new vscode.Position(1, 0), text: 'import os\n' })
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe(`PAY_KEY=${KEY}\n`)
  })

  it('refuses to write a secret into a .env that git tracks', async () => {
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
    git('init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(root, '.env'), 'A=1\n')
    git('add', '-f', '.env')
    const text = `const stripeKey = "${KEY}"\n`
    const doc = createMockTextDocument(text, path.join(root, 'a.ts'))
    const start = text.indexOf(KEY)
    await expect(moveToEnv(doc, start, start + KEY.length)).rejects.toThrow(/tracked by git/)
    expect(workspace.applyEdit).not.toHaveBeenCalled()
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('A=1\n')
  })

  it('refuses when git tracks a differently-cased .env (the same file on Windows and macOS)', async () => {
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
    git('init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(root, '.Env'), 'A=1\n')
    git('add', '-f', '.Env')
    const text = `const stripeKey = "${KEY}"\n`
    const doc = createMockTextDocument(text, path.join(root, 'a.ts'))
    const start = text.indexOf(KEY)
    await expect(moveToEnv(doc, start, start + KEY.length)).rejects.toThrow(/tracked by git/)
  })

  it('aborts before editing when git cannot read the repository, instead of assuming there is none', async () => {
    fs.writeFileSync(path.join(root, '.git'), 'garbage\n')
    const text = `const stripeKey = "${KEY}"\n`
    const doc = createMockTextDocument(text, path.join(root, 'a.ts'))
    const start = text.indexOf(KEY)
    await expect(moveToEnv(doc, start, start + KEY.length)).rejects.toThrow()
    expect(workspace.applyEdit).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(root, '.env'))).toBe(false)
  })

  it('asks git whether .env is ignored, so a later negation cannot expose it', async () => {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
    fs.writeFileSync(path.join(root, '.gitignore'), '.env\n!.e*\n')
    const text = `const stripeKey = "${KEY}"\n`
    const doc = createMockTextDocument(text, path.join(root, 'a.ts'))
    const start = text.indexOf(KEY)
    const r = await moveToEnv(doc, start, start + KEY.length)
    expect(r.gitignoreUpdated).toBe(true)
    expect(fs.readFileSync(path.join(root, '.gitignore'), 'utf8')).toBe('.env\n!.e*\n.env\n')
  })

  it('aborts when an existing .env cannot be read, instead of replacing it', async () => {
    fs.mkdirSync(path.join(root, '.env')) // reading a directory fails with EISDIR, not ENOENT
    const text = `const stripeKey = "${KEY}"\n`
    const doc = createMockTextDocument(text, path.join(root, 'a.ts'))
    const start = text.indexOf(KEY)
    await expect(moveToEnv(doc, start, start + KEY.length)).rejects.toThrow()
    expect(workspace.applyEdit).not.toHaveBeenCalled()
  })

  it('writes nothing when the editor rejects the edit, and refuses files outside the workspace', async () => {
    workspace.applyEdit.mockResolvedValueOnce(false)
    const text = `const stripeKey = "${KEY}"\n`
    const doc = createMockTextDocument(text, path.join(root, 'a.ts'))
    const start = text.indexOf(KEY)
    await expect(moveToEnv(doc, start, start + KEY.length)).rejects.toThrow(/rejected/)
    expect(fs.existsSync(path.join(root, '.env'))).toBe(false)
    const outside = createMockTextDocument(text, path.join(path.dirname(root), 'elsewhere.ts'))
    await expect(moveToEnv(outside, start, start + KEY.length)).rejects.toThrow(/workspace folder/)
  })
})

describe('scanWorkspace', () => {
  it('scans readable text files in batches and reports progress and what it left out', async () => {
    const files: vscode.Uri[] = []
    for (let i = 0; i < 60; i++) {
      const f = path.join(root, `f${i}.ts`)
      fs.writeFileSync(f, i === 7 ? `const awsAccessKeyId = "${FAKE_AWS_KEY}"\n` : 'const x = 1\n')
      files.push(vscode.Uri.file(f))
    }
    const bin = path.join(root, 'blob.bin')
    fs.writeFileSync(bin, Buffer.from([0, 1, 2, 3]))
    files.push(vscode.Uri.file(bin))
    const large = path.join(root, 'bundle.js')
    fs.writeFileSync(large, `const awsAccessKeyId = "${FAKE_AWS_KEY}"\n`.padEnd(FULL_SCAN_BYTES + 1))
    files.push(vscode.Uri.file(large))
    const huge = path.join(root, 'dump.sql')
    fs.closeSync(fs.openSync(huge, 'w'))
    fs.truncateSync(huge, MAX_SCAN_BYTES + 1)
    files.push(vscode.Uri.file(huge))
    workspace.findFiles.mockResolvedValueOnce(files)
    const provider = new SecretsDiagnosticProvider(new ConfigService())
    const report = vi.fn()
    const r = await scanWorkspace(provider, { report }, { isCancellationRequested: false, onCancellationRequested: vi.fn() } as never)
    expect(r).toEqual({ files: 61, findings: 2, cancelled: false, coverage: { ...fullCoverage(), binary: 1, tooLarge: 1, rulesOnly: 1 } })
    expect(scanSummary(r)).toBe(
      'Scanned 61 files: 2 findings (see Problems). 1 binary file skipped, 1 file over 16 MB NOT scanned, 1 file over 1 MB checked with the vendor rules only.'
    )
    expect(scanSummary({ files: 3, findings: 1, cancelled: true, coverage: fullCoverage() })).toBe('Stopped after 3 files: 1 finding (see Problems).')
    expect(report).toHaveBeenCalledTimes(2)
  })

  it('scans the editor text, not the disk, for files with unsaved edits', async () => {
    const file = path.join(root, 'open.ts')
    const secretLine = `const awsAccessKeyId = "${FAKE_AWS_KEY}"`
    fs.writeFileSync(file, `${secretLine}\n`)
    const doc = createMockTextDocument(`\n\n\n${secretLine}\n`, file)
    workspace.textDocuments = [doc]
    workspace.findFiles.mockResolvedValueOnce([vscode.Uri.file(file)])
    try {
      const provider = new SecretsDiagnosticProvider(new ConfigService())
      const token = { isCancellationRequested: false, onCancellationRequested: vi.fn() }
      const r = await scanWorkspace(provider, { report: vi.fn() }, token as never)
      expect(r.findings).toBe(1)
      expect(provider.findingsFor(doc.uri)[0].startOffset).toBe(doc.getText().indexOf(FAKE_AWS_KEY))
    } finally {
      workspace.textDocuments = []
    }
  })

  it('says so when the model did not work', async () => {
    const file = path.join(root, 'plain.ts')
    fs.writeFileSync(file, 'const x = 1\n')
    const token = { isCancellationRequested: false, onCancellationRequested: vi.fn() }
    const broken = { meta: {}, scorer: { scoreRaw: () => Promise.reject(new Error('out of memory')) } } as never
    fs.writeFileSync(path.join(root, 'scored.ts'), `const password = "${['Maple', '42', 'river'].join('')}"\n`)
    for (const [decider, name] of [['rules', 'plain.ts'], [broken, 'scored.ts']] as const) {
      workspace.findFiles.mockResolvedValueOnce([vscode.Uri.file(path.join(root, name))])
      const provider = new SecretsDiagnosticProvider(new ConfigService(), async () => decider)
      expect(scanSummary(await scanWorkspace(provider, { report: vi.fn() }, token as never))).toContain('because the model does NOT work')
    }
  })

  it('stops between batches when cancelled', async () => {
    workspace.findFiles.mockResolvedValueOnce(Array.from({ length: 120 }, (_, i) => vscode.Uri.file(path.join(root, `missing${i}.ts`))))
    const token = { isCancellationRequested: true, onCancellationRequested: vi.fn() }
    const r = await scanWorkspace(new SecretsDiagnosticProvider(new ConfigService()), { report: vi.fn() }, token as never)
    expect(r.cancelled).toBe(true)
  })
})

describe('suppressionRootFor', () => {
  it('is the repository root, which the CLI and the hook use, when a subfolder is open', () => {
    const repo = path.join(root, 'mono')
    const folder = path.join(repo, 'packages', 'api')
    fs.mkdirSync(path.join(folder, 'src'), { recursive: true })
    fs.mkdirSync(path.join(repo, '.git'))
    workspace.getWorkspaceFolder.mockImplementation(() => ({ uri: vscode.Uri.file(folder), name: 'api', index: 0 }) as never)
    expect(suppressionRootFor(path.join(folder, 'src', 'a.ts'))).toBe(repo)
    workspace.getWorkspaceFolder.mockImplementation(() => undefined)
    expect(suppressionRootFor(path.join(folder, 'src', 'a.ts'))).toBeUndefined()
  })
})

describe('git commands', () => {
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, encoding: 'utf8' })

  it('scans history and installs the pre-commit hook', async () => {
    git('init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(root, 'cfg.ts'), `const awsAccessKeyId = "${FAKE_AWS_KEY}"\n`)
    git('add', '-A')
    git('commit', '-q', '-m', 'add')
    fs.writeFileSync(path.join(root, 'cfg.ts'), 'const awsAccessKeyId = process.env.KEY\n')
    git('commit', '-q', '-am', 'remove')
    const report = vi.fn()
    const r = await scanGitHistory(root, null, { report }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as never)
    expect(r.commits).toBe(2)
    expect(r.findings).toBe(1)
    expect(r.lines[0]).toMatch(/cfg\.ts:1:\d+ {2}high/)
    expect(r.lines.join('\n')).not.toContain(FAKE_AWS_KEY)

    // A model that fails in the middle leaves the vendor rules, and a note.
    const broken = { meta: {}, scorer: { scoreRaw: () => Promise.reject(new Error('out of memory')) } } as never
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as never
    const without = await scanGitHistory(root, broken, { report }, token)
    expect(without.findings).toBe(1)
    expect(without.notes.join()).toContain('because the model does NOT work')

    expect(await installPreCommitHook(root)).toMatch(/Pre-commit hook created/)
    expect(fs.readFileSync(path.join(root, '.git', 'hooks', 'pre-commit'), 'utf8')).toContain('aegis')
  }, 30_000)
})

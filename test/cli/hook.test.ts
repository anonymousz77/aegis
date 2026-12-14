import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BEGIN, END, installHook, uninstallHook } from '../../src/cli/hook'

let dir: string
let hook: string

beforeEach(() => {
  fs.mkdirSync(path.join(process.cwd(), '.vitest-tmp'), { recursive: true })
  dir = fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'hook-'))
  hook = path.join(dir, 'pre-commit')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const read = (): string => fs.readFileSync(hook, 'utf8')

describe('pre-commit hook installer', () => {
  it('creates an executable hook that scans staged changes', () => {
    expect(installHook(dir, { failOn: 'high' })).toBe('created')
    const body = read()
    expect(body.startsWith('#!/bin/sh\n')).toBe(true)
    expect(body).toContain(BEGIN)
    expect(body).toContain('scan --staged --fail-on high')
    if (process.platform !== 'win32') expect(fs.statSync(hook).mode & 0o111).not.toBe(0)
  })

  it('chains into an existing hook by inserting its block right after the shebang', () => {
    fs.writeFileSync(hook, '#!/usr/bin/env bash\necho existing\nexit 0\n')
    expect(installHook(dir, { failOn: 'medium' })).toBe('chained')
    const body = read()
    expect(body.split('\n')[0]).toBe('#!/usr/bin/env bash')
    expect(body.indexOf(BEGIN)).toBeLessThan(body.indexOf('echo existing'))
    expect(body).toContain('--fail-on medium')
    expect(body).toContain('exit 0')
  })

  it('is idempotent and updates the options of an installed block', () => {
    installHook(dir, { failOn: 'high' })
    expect(installHook(dir, { failOn: 'low' })).toBe('updated')
    const body = read()
    expect(body.split(BEGIN)).toHaveLength(2)
    expect(body).toContain('--fail-on low')
    expect(body).not.toContain('--fail-on high')
  })

  it('uninstall removes only its block, and the file when nothing else is left', () => {
    fs.writeFileSync(hook, '#!/bin/sh\necho mine\n')
    installHook(dir, { failOn: 'high' })
    expect(uninstallHook(dir)).toBe('removed')
    expect(read()).toBe('#!/bin/sh\necho mine\n')

    fs.rmSync(hook)
    installHook(dir, { failOn: 'high' })
    expect(uninstallHook(dir)).toBe('deleted')
    expect(fs.existsSync(hook)).toBe(false)
    expect(uninstallHook(dir)).toBe('absent')
  })

  it.skipIf(process.platform === 'win32')('never runs a program from the repository, which a branch could bring along', () => {
    installHook(dir, { failOn: 'high' })
    const bin = path.join(dir, 'node_modules', '.bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'aegis'), '#!/bin/sh\ntouch planted-ran\n', { mode: 0o755 })
    const run = spawnSync('/bin/sh', [hook], { cwd: dir, env: { PATH: '/nonexistent' }, encoding: 'utf8' })
    expect(fs.existsSync(path.join(dir, 'planted-ran'))).toBe(false)
    expect(run.status).toBe(0)
    expect(run.stderr).toContain('CLI not found')
  })

  it('refuses to edit a hook with an unbalanced marker', () => {
    fs.writeFileSync(hook, `#!/bin/sh\n${BEGIN}\necho half\n`)
    expect(() => installHook(dir, { failOn: 'high' })).toThrow(/marker/)
    expect(read()).not.toContain(END)
  })

  // Symlink creation needs elevated rights on Windows; the check itself is platform-independent.
  it.skipIf(process.platform === 'win32')('never writes through a symlinked hook (a repository could point it anywhere)', () => {
    const target = path.join(dir, 'elsewhere.sh')
    fs.writeFileSync(target, '#!/bin/sh\necho victim\n')
    fs.symlinkSync(target, hook)
    expect(() => installHook(dir, { failOn: 'high' })).toThrow(/symbolic link/)
    expect(() => uninstallHook(dir)).toThrow(/symbolic link/)
    expect(fs.readFileSync(target, 'utf8')).toBe('#!/bin/sh\necho victim\n')
  })
})

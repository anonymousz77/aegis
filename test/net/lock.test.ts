import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { withFileLock } from '../../src/net/lock'

describe('withFileLock', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-lock-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('serialises critical sections and releases the lock', async () => {
    const lock = path.join(dir, 'x.lock')
    const order: string[] = []
    const run = (name: string): Promise<void> =>
      withFileLock(
        lock,
        async () => {
          order.push(`${name}:in`)
          await new Promise((r) => setTimeout(r, 30))
          order.push(`${name}:out`)
        },
        { pollMs: 5 }
      )
    await Promise.all([run('a'), run('b')])
    expect(order[1]).toBe(order[0].replace(':in', ':out'))
    expect(fs.existsSync(lock)).toBe(false)
  })

  it('breaks a stale lock left by a crashed process', async () => {
    const lock = path.join(dir, 'x.lock')
    fs.writeFileSync(lock, '{"pid":999999}')
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(lock, old, old)
    expect(await withFileLock(lock, async () => 42, { staleMs: 1_000 })).toBe(42)
  })

  it('waits for a fresh lock and can be aborted while waiting', async () => {
    const lock = path.join(dir, 'x.lock')
    fs.writeFileSync(lock, '{}')
    const ac = new AbortController()
    const p = withFileLock(lock, async () => 1, { pollMs: 5, signal: ac.signal })
    setTimeout(() => ac.abort(), 30)
    await expect(p).rejects.toThrow(/abort/)
    expect(fs.existsSync(lock)).toBe(true)
  })

  it('releases the lock when the critical section throws', async () => {
    const lock = path.join(dir, 'x.lock')
    await expect(withFileLock(lock, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    expect(fs.existsSync(lock)).toBe(false)
  })
})

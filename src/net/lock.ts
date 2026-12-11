import * as fs from 'node:fs'

/**
 * Cross-process mutual exclusion with an exclusive-create lock file.
 *
 * The holder writes `{pid, at}` and touches the file every `heartbeatMs`. A
 * waiter treats a lock as stale when its mtime is older than `staleMs` (the
 * holder crashed) and removes it. Several VS Code windows share the same
 * globalStorage directory, so model downloads must not interleave writes.
 */
export interface LockOptions {
  staleMs?: number
  pollMs?: number
  heartbeatMs?: number
  signal?: AbortSignal
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        reject(new Error('download aborted'))
      },
      { once: true }
    )
  })
}

async function tryAcquire(lockPath: string): Promise<boolean> {
  try {
    const fh = await fs.promises.open(lockPath, 'wx')
    await fh.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    await fh.close()
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }
}

export async function withFileLock<T>(lockPath: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const staleMs = opts.staleMs ?? 30_000
  const pollMs = opts.pollMs ?? 250
  const heartbeatMs = opts.heartbeatMs ?? 5_000

  for (;;) {
    if (opts.signal?.aborted) throw new Error('download aborted')
    if (await tryAcquire(lockPath)) break
    try {
      const st = await fs.promises.stat(lockPath)
      if (Date.now() - st.mtimeMs > staleMs) {
        await fs.promises.rm(lockPath, { force: true })
        continue
      }
    } catch {
      continue // released between our attempts
    }
    await sleep(pollMs, opts.signal)
  }

  const heartbeat = setInterval(() => {
    const now = new Date()
    fs.promises.utimes(lockPath, now, now).catch(() => undefined)
  }, heartbeatMs)
  heartbeat.unref?.()
  try {
    return await fn()
  } finally {
    clearInterval(heartbeat)
    await fs.promises.rm(lockPath, { force: true })
  }
}

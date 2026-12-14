import { describe, expect, it } from 'vitest'
import { keepAlive } from '../../src/runtime/keepAlive'

describe('keepAlive', () => {
  it('holds the event loop until the work has ended, well or badly', async () => {
    const timers = (): number => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
    const before = timers()
    let during = 0
    const work = async (): Promise<number> => {
      during = timers()
      return 7
    }
    await expect(keepAlive(work)).resolves.toBe(7)
    expect(during).toBe(before + 1)
    await expect(keepAlive(() => Promise.reject(new Error('no')))).rejects.toThrow('no')
    expect(timers()).toBe(before)
  })
})

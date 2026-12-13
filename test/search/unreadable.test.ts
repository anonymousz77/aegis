import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { expect, it, vi } from 'vitest'
import { workspaceFiles } from '../../src/search/indexer'

// Windows has no simple way to take the right to read a folder away.
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof fs>()
  const readdirSync = (dir: string, options: object): unknown => {
    if (path.basename(dir) === 'closed') throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    return actual.readdirSync(dir, options as never)
  }
  return { ...actual, readdirSync }
})

it('skips a folder it may not read instead of giving up, and says so', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-closed-')))
  try {
    for (const dir of ['open', 'closed']) {
      fs.mkdirSync(path.join(root, dir))
      fs.writeFileSync(path.join(root, dir, 'a.txt'), 'some content here\n')
    }
    const warnings: string[] = []
    expect(await workspaceFiles(root, [], (m) => warnings.push(m))).toEqual(['open/a.txt'])
    expect(warnings).toEqual(['closed is not indexed: permission denied'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { EgressGuard, type Transport, type TransportResponse } from '../../src/net/guard'
import { downloadFile, ensureModel, verifyModel, IntegrityError, AbortError } from '../../src/net/downloader'
import type { ManifestFile, ModelManifest } from '../../src/net/manifest'

const BASE = 'https://huggingface.co/o/m/resolve/0123abcd'

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

/** A fake server: serves `content` for `url`, honouring Range unless told not to. */
function serve(
  files: Record<string, Buffer>,
  opts: { ignoreRange?: boolean; corruptAt?: number; truncateTo?: number; failFirstAfter?: number } = {}
): Transport & { requests: Array<{ url: string; range?: string }> } {
  const requests: Array<{ url: string; range?: string }> = []
  let failed = false
  const t = (async (url: URL, headers: Record<string, string>): Promise<TransportResponse> => {
    requests.push({ url: url.toString(), range: headers['Range'] })
    let content = files[url.toString()]
    if (!content) return { status: 404, headers: {}, body: (async function* (): AsyncGenerator<Uint8Array> {})(), destroy: () => undefined }
    if (opts.corruptAt !== undefined) {
      content = Buffer.from(content)
      content[opts.corruptAt] ^= 0xff
    }
    if (opts.truncateTo !== undefined) content = content.subarray(0, opts.truncateTo)
    const m = /^bytes=(\d+)-$/.exec(headers['Range'] ?? '')
    let status = 200
    let start = 0
    const h: Record<string, string> = { 'content-length': String(content.length) }
    if (m && !opts.ignoreRange) {
      start = Number(m[1])
      status = 206
      h['content-range'] = `bytes ${start}-${content.length - 1}/${content.length}`
    }
    const slice = content.subarray(start)
    const failAfter = !failed ? opts.failFirstAfter : undefined
    if (failAfter !== undefined) failed = true
    return {
      status,
      headers: h,
      body: (async function* (): AsyncGenerator<Uint8Array> {
        const chunk = 1000
        for (let i = 0; i < slice.length; i += chunk) {
          if (failAfter !== undefined && i >= failAfter) throw new Error('connection reset')
          yield slice.subarray(i, Math.min(i + chunk, slice.length))
        }
      })(),
      destroy: () => undefined,
    }
  }) as unknown as Transport & { requests: Array<{ url: string; range?: string }> }
  t.requests = requests
  return t
}

function entry(name: string, content: Buffer): ManifestFile {
  return { path: name, url: `${BASE}/${name}`, size: content.length, sha256: sha256(content) }
}

describe('downloader', () => {
  let dir: string
  const content = crypto.randomBytes(25_000)

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-dl-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function guardFor(t: Transport, urls: string[]): EgressGuard {
    return new EgressGuard({ allowedUrls: urls, allowedRedirectHostSuffixes: [], transport: t })
  }

  it('downloads, verifies and atomically places the file', async () => {
    const f = entry('model.onnx', content)
    const t = serve({ [f.url]: content })
    const dest = path.join(dir, 'model.onnx')
    const progress: number[] = []
    await downloadFile(guardFor(t, [f.url]), f, dest, { onProgress: (p) => progress.push(p.received) })
    expect(fs.readFileSync(dest).equals(content)).toBe(true)
    expect(fs.existsSync(dest + '.part')).toBe(false)
    expect(progress.at(-1)).toBe(content.length)
  })

  it('resumes from an existing .part file with a Range request', async () => {
    const f = entry('model.onnx', content)
    const dest = path.join(dir, 'model.onnx')
    fs.writeFileSync(dest + '.part', content.subarray(0, 10_000))
    const t = serve({ [f.url]: content })
    await downloadFile(guardFor(t, [f.url]), f, dest)
    expect(t.requests).toEqual([{ url: f.url, range: 'bytes=10000-' }])
    expect(fs.readFileSync(dest).equals(content)).toBe(true)
  })

  it('restarts from zero when the server ignores Range and answers 200', async () => {
    const f = entry('model.onnx', content)
    const dest = path.join(dir, 'model.onnx')
    fs.writeFileSync(dest + '.part', content.subarray(0, 10_000))
    await downloadFile(guardFor(serve({ [f.url]: content }, { ignoreRange: true }), [f.url]), f, dest)
    expect(fs.readFileSync(dest).equals(content)).toBe(true)
  })

  it('discards a .part file that is larger than the expected size', async () => {
    const f = entry('model.onnx', content)
    const dest = path.join(dir, 'model.onnx')
    fs.writeFileSync(dest + '.part', Buffer.concat([content, Buffer.from('extra')]))
    const t = serve({ [f.url]: content })
    await downloadFile(guardFor(t, [f.url]), f, dest)
    expect(t.requests[0].range).toBeUndefined()
    expect(fs.readFileSync(dest).equals(content)).toBe(true)
  })

  it('rejects corrupted bytes, deletes the partial file and never places the destination', async () => {
    const f = entry('model.onnx', content)
    const dest = path.join(dir, 'model.onnx')
    const t = serve({ [f.url]: content }, { corruptAt: 1234 })
    await expect(downloadFile(guardFor(t, [f.url]), f, dest)).rejects.toBeInstanceOf(IntegrityError)
    expect(fs.existsSync(dest)).toBe(false)
    expect(fs.existsSync(dest + '.part')).toBe(false)
  })

  it('keeps a short response for resume instead of discarding it', async () => {
    const f = entry('model.onnx', content)
    const dest = path.join(dir, 'model.onnx')
    await expect(
      downloadFile(guardFor(serve({ [f.url]: content }, { truncateTo: 100 }), [f.url]), f, dest)
    ).rejects.toThrow(/ended early/)
    expect(fs.existsSync(dest)).toBe(false)
    expect(fs.statSync(dest + '.part').size).toBe(100)
    const t = serve({ [f.url]: content })
    await downloadFile(guardFor(t, [f.url]), f, dest)
    expect(t.requests[0].range).toBe('bytes=100-')
    expect(fs.readFileSync(dest).equals(content)).toBe(true)
  })

  it('promotes a complete, valid .part left by a crash before rename, without network', async () => {
    const f = entry('model.onnx', content)
    const dest = path.join(dir, 'model.onnx')
    fs.writeFileSync(dest + '.part', content)
    const t = serve({ [f.url]: content })
    await downloadFile(guardFor(t, [f.url]), f, dest)
    expect(t.requests).toEqual([])
    expect(fs.readFileSync(dest).equals(content)).toBe(true)
  })

  it('discards a complete-size .part with the wrong hash and downloads again', async () => {
    const f = entry('model.onnx', content)
    const dest = path.join(dir, 'model.onnx')
    fs.writeFileSync(dest + '.part', Buffer.alloc(content.length))
    const t = serve({ [f.url]: content })
    await downloadFile(guardFor(t, [f.url]), f, dest)
    expect(t.requests[0].range).toBeUndefined()
    expect(fs.readFileSync(dest).equals(content)).toBe(true)
  })

  it('keeps the partial bytes after a connection reset so the next call resumes', async () => {
    const f = entry('model.onnx', content)
    const dest = path.join(dir, 'model.onnx')
    const t = serve({ [f.url]: content }, { failFirstAfter: 8_000 })
    const guard = guardFor(t, [f.url])
    await expect(downloadFile(guard, f, dest)).rejects.toThrow(/connection reset/)
    expect(fs.statSync(dest + '.part').size).toBe(8_000)
    await downloadFile(guard, f, dest)
    expect(t.requests[1].range).toBe('bytes=8000-')
    expect(fs.readFileSync(dest).equals(content)).toBe(true)
  })

  it('does nothing when the destination already exists with the right hash', async () => {
    const f = entry('model.onnx', content)
    const dest = path.join(dir, 'model.onnx')
    fs.writeFileSync(dest, content)
    const t = serve({ [f.url]: content })
    await downloadFile(guardFor(t, [f.url]), f, dest)
    expect(t.requests).toEqual([])
  })

  it('replaces an existing destination whose hash is wrong', async () => {
    const f = entry('model.onnx', content)
    const dest = path.join(dir, 'model.onnx')
    fs.writeFileSync(dest, Buffer.alloc(content.length))
    await downloadFile(guardFor(serve({ [f.url]: content }), [f.url]), f, dest)
    expect(fs.readFileSync(dest).equals(content)).toBe(true)
  })

  it('fails on HTTP errors', async () => {
    const f = entry('missing.onnx', content)
    await expect(
      downloadFile(guardFor(serve({}), [f.url]), f, path.join(dir, 'missing.onnx'))
    ).rejects.toThrow(/404/)
  })

  it('honours an abort signal', async () => {
    const f = entry('model.onnx', content)
    const ac = new AbortController()
    ac.abort()
    await expect(
      downloadFile(guardFor(serve({ [f.url]: content }), [f.url]), f, path.join(dir, 'model.onnx'), {
        signal: ac.signal,
      })
    ).rejects.toThrow(/abort/i)
  })

  it('refuses a manifest path that escapes the model directory', async () => {
    const evil: ModelManifest = {
      id: 'x',
      description: '',
      license: 'MIT',
      source: '',
      files: [{ ...entry('a', content), path: '../../escape.bin' }],
    }
    await expect(ensureModel(guardFor(serve({}), []), evil, dir)).rejects.toThrow(/outside/)
  })

  it('ensureModel downloads all files once, de-duplicating concurrent callers', async () => {
    const a = Buffer.from('tokenizer-json')
    const b = crypto.randomBytes(5_000)
    const model: ModelManifest = {
      id: 'm',
      description: '',
      license: 'MIT',
      source: '',
      files: [entry('tokenizer.json', a), entry('onnx/model.onnx', b)],
    }
    const t = serve({ [model.files[0].url]: a, [model.files[1].url]: b })
    const guard = guardFor(t, model.files.map((f) => f.url))
    const [p1, p2] = await Promise.all([ensureModel(guard, model, dir), ensureModel(guard, model, dir)])
    expect(p1).toEqual(p2)
    expect(t.requests).toHaveLength(2)
    expect(fs.readFileSync(p1['onnx/model.onnx']).equals(b)).toBe(true)
    const status = await verifyModel(model, dir)
    expect(status.map((s) => s.status)).toEqual(['ok', 'ok'])
  })

  it('verifyModel reports missing and corrupt files', async () => {
    const a = Buffer.from('aaa')
    const b = Buffer.from('bbb')
    const model: ModelManifest = {
      id: 'm',
      description: '',
      license: 'MIT',
      source: '',
      files: [entry('a.bin', a), entry('b.bin', b)],
    }
    fs.writeFileSync(path.join(dir, 'a.bin'), 'zzz')
    const status = await verifyModel(model, dir)
    expect(status).toEqual([
      { path: 'a.bin', status: 'corrupt' },
      { path: 'b.bin', status: 'missing' },
    ])
  })

  it('concurrent callers each get progress; one cancelling does not cancel the other', async () => {
    const big = crypto.randomBytes(200_000)
    const f = entry('big.onnx', big)
    const model: ModelManifest = { id: 'm', description: '', license: 'MIT', source: '', files: [f] }
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const base = serve({ [f.url]: big })
    const slow = (async (url: URL, headers: Record<string, string>) => {
      const res = await base(url, headers)
      const body = res.body
      return {
        ...res,
        body: (async function* (): AsyncGenerator<Uint8Array> {
          let first = true
          for await (const c of body) {
            yield c
            if (first) {
              first = false
              await gate
            }
          }
        })(),
      }
    }) as unknown as Transport
    const guard = guardFor(slow, [f.url])
    const p1: number[] = []
    const p2: number[] = []
    const ac1 = new AbortController()
    const c1 = ensureModel(guard, model, dir, { signal: ac1.signal, onProgress: (p) => p1.push(p.received) })
    const c2 = ensureModel(guard, model, dir, { onProgress: (p) => p2.push(p.received) })
    await new Promise((r) => setTimeout(r, 20))
    ac1.abort()
    await expect(c1).rejects.toBeInstanceOf(AbortError)
    release()
    await c2
    expect(p2.at(-1)).toBe(big.length)
    expect(fs.readFileSync(path.join(dir, 'big.onnx')).equals(big)).toBe(true)
    expect(base.requests).toHaveLength(1)
  })

  it('the transfer stops when every caller has cancelled', async () => {
    const big = crypto.randomBytes(100_000)
    const f = entry('big.onnx', big)
    const model: ModelManifest = { id: 'm', description: '', license: 'MIT', source: '', files: [f] }
    let seenSignal: AbortSignal | undefined
    const hang = (async (_url: URL, _h: Record<string, string>, signal?: AbortSignal) => {
      seenSignal = signal
      return {
        status: 200,
        headers: {},
        body: (async function* (): AsyncGenerator<Uint8Array> {
          yield big.subarray(0, 10)
          await new Promise((r) => setTimeout(r, 50))
          yield big.subarray(10, 20)
        })(),
        destroy: (): void => undefined,
      }
    }) as unknown as Transport
    const guard = guardFor(hang, [f.url])
    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const c1 = ensureModel(guard, model, dir, { signal: ac1.signal })
    const c2 = ensureModel(guard, model, dir, { signal: ac2.signal })
    // Wait until the shared transfer has actually started (lock taken, request
    // sent); a fixed sleep raced with lock acquisition on a busy machine.
    await vi.waitFor(() => expect(seenSignal).toBeDefined(), { timeout: 5000, interval: 5 })
    ac1.abort()
    expect(seenSignal?.aborted).toBe(false)
    ac2.abort()
    expect(seenSignal?.aborted).toBe(true)
    await expect(c1).rejects.toBeInstanceOf(AbortError)
    await expect(c2).rejects.toBeInstanceOf(AbortError)
  })

  it('two independent writers (e.g. two windows) are serialised by the lock file', async () => {
    const f = entry('model.onnx', content)
    const dest = path.join(dir, 'model.onnx')
    const t = serve({ [f.url]: content })
    const guard = guardFor(t, [f.url])
    await Promise.all([downloadFile(guard, f, dest), downloadFile(guard, f, dest)])
    expect(t.requests).toHaveLength(1)
    expect(fs.readFileSync(dest).equals(content)).toBe(true)
    expect(fs.existsSync(dest + '.lock')).toBe(false)
  })
})

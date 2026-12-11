import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as https from 'node:https'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AddressInfo } from 'node:net'
import selfsigned from 'selfsigned'
import { createHttpsTransport, httpsTransport, EgressGuard } from '../../src/net/guard'
import { downloadFile } from '../../src/net/downloader'

/**
 * Exercises the real HTTPS transport end to end against a local server with a
 * certificate generated in memory for this run (nothing is committed).
 */
describe('https transport against a local TLS server', () => {
  let server: https.Server
  let base: string
  let ca: string
  const payload = crypto.randomBytes(50_000)
  let rangeSeen: string | undefined

  beforeAll(async () => {
    const pems = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
      keySize: 2048,
      extensions: [{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }, { type: 2, value: 'localhost' }] }],
    })
    ca = pems.cert
    server = https.createServer({ key: pems.private, cert: pems.cert }, (req, res) => {
      if (req.url === '/model.bin') {
        rangeSeen = req.headers['range']
        const m = /^bytes=(\d+)-$/.exec(req.headers['range'] ?? '')
        if (m) {
          const start = Number(m[1])
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
            'Content-Length': payload.length - start,
          })
          res.end(payload.subarray(start))
        } else {
          res.writeHead(200, { 'Content-Length': payload.length, 'X-Test': 'Yes' })
          res.end(payload)
        }
      } else if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/model.bin' })
        res.end()
      } else if (req.url === '/slow') {
        // never answers
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  })

  it('returns status, lower-cased headers and a streaming body', async () => {
    const res = await createHttpsTransport({ ca })(new URL(`${base}/model.bin`), {})
    expect(res.status).toBe(200)
    expect(res.headers['x-test']).toBe('Yes')
    const chunks: Uint8Array[] = []
    for await (const c of res.body) chunks.push(c)
    expect(Buffer.concat(chunks).equals(payload)).toBe(true)
  })

  it('does not follow redirects itself (the guard does)', async () => {
    const res = await createHttpsTransport({ ca })(new URL(`${base}/redirect`), {})
    expect(res.status).toBe(302)
    expect(res.headers['location']).toBe('/model.bin')
    res.destroy()
  })

  it('rejects an untrusted certificate with the default transport', async () => {
    await expect(httpsTransport(new URL(`${base}/model.bin`), {})).rejects.toThrow(/certificate/i)
  })

  it('rejects non-https URLs', async () => {
    await expect(httpsTransport(new URL('http://127.0.0.1/x'), {})).rejects.toThrow(/https/)
  })

  it('times out', async () => {
    await expect(createHttpsTransport({ ca, timeoutMs: 200 })(new URL(`${base}/slow`), {})).rejects.toThrow(/timeout/)
  })

  it('a full verified, resumed download over real TLS', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-tls-'))
    try {
      const url = `${base}/model.bin`
      const file = {
        path: 'model.bin',
        url,
        size: payload.length,
        sha256: crypto.createHash('sha256').update(payload).digest('hex'),
      }
      const guard = new EgressGuard({ allowedUrls: [url], allowedRedirectHostSuffixes: [], transport: createHttpsTransport({ ca }) })
      const dest = path.join(dir, 'model.bin')
      fs.writeFileSync(dest + '.part', payload.subarray(0, 12_345))
      await downloadFile(guard, file, dest)
      expect(rangeSeen).toBe('bytes=12345-')
      expect(fs.readFileSync(dest).equals(payload)).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** Serves dist/ with the headers of vercel.json, matched per path as Vercel does, and compressed like on Vercel, so that local checks run under the real policy. */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(SITE, 'dist')
const PORT = Number(process.env.PORT ?? 4311)
// Every rule whose source matches the path applies, in order; the account pages have a policy of their own.
const RULES = JSON.parse(fs.readFileSync(path.join(SITE, 'vercel.json'), 'utf8')).headers.map(({ source, headers }) => ({ match: new RegExp(`^${source}$`), headers }))
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json' }

http
  .createServer((req, res) => {
    const url = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
    const inside = path.join(DIST, path.normalize(url))
    const file = [inside, `${inside}.html`, path.join(inside, 'index.html')].find((f) => f.startsWith(DIST) && fs.existsSync(f) && fs.statSync(f).isFile())
    for (const rule of RULES) if (rule.match.test(url)) for (const { key, value } of rule.headers) res.setHeader(key, value)
    const body = fs.createReadStream(file ?? path.join(DIST, '404.html'))
    const type = TYPES[file ? path.extname(file) : '.html'] ?? 'application/octet-stream'
    const compress = /^text|json|xml/.test(type) && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')
    if (compress) res.setHeader('Content-Encoding', 'gzip')
    res.writeHead(file ? 200 : 404, { 'Content-Type': type })
    if (compress) body.pipe(zlib.createGzip()).pipe(res)
    else body.pipe(res)
  })
  .listen(PORT, '127.0.0.1', () => process.stdout.write(`http://localhost:${PORT}\n`))

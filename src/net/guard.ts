import * as https from 'node:https'

/**
 * The egress guard is the only code in Aegis allowed to open a network
 * connection (ADR-0008). It permits GET requests to exact manifest URLs and
 * HTTPS redirects to an explicit list of host suffixes, and nothing else.
 * A static test fails the build if any other bundled module references a
 * network API, and a runtime test proves the other features make no calls.
 */

export interface TransportResponse {
  status: number
  /** Lower-case header names. */
  headers: Record<string, string | undefined>
  body: AsyncIterable<Uint8Array>
  destroy(): void
}

/** Performs exactly one request; never follows redirects itself. */
export type Transport = (url: URL, headers: Record<string, string>, signal?: AbortSignal) => Promise<TransportResponse>

export class EgressBlockedError extends Error {
  constructor(
    readonly url: string,
    readonly reason: string
  ) {
    super(`Aegis blocked a network request to ${url}: ${reason}`)
    this.name = 'EgressBlockedError'
  }
}

export interface GuardStats {
  allowed: number
  blocked: number
  lastBlocked?: { url: string; reason: string; at: string }
}

export interface GuardOptions {
  allowedUrls: Iterable<string>
  allowedRedirectHostSuffixes: readonly string[]
  transport?: Transport
  maxRedirects?: number
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export class EgressGuard {
  private readonly allowedUrls: Set<string>
  private readonly suffixes: readonly string[]
  private readonly transport: Transport
  private readonly maxRedirects: number
  private readonly counters: GuardStats = { allowed: 0, blocked: 0 }

  constructor(opts: GuardOptions) {
    this.allowedUrls = new Set(opts.allowedUrls)
    this.suffixes = opts.allowedRedirectHostSuffixes
    this.transport = opts.transport ?? httpsTransport
    this.maxRedirects = opts.maxRedirects ?? 5
  }

  /** True if `host` equals a suffix without its leading dot, or ends with the suffix. */
  isRedirectHostAllowed(host: string): boolean {
    const h = host.toLowerCase()
    return this.suffixes.some((s) => h === s.slice(1) || h.endsWith(s))
  }

  describe(): { urls: string[]; redirectHostSuffixes: string[] } {
    return { urls: [...this.allowedUrls], redirectHostSuffixes: [...this.suffixes] }
  }

  stats(): GuardStats {
    return { ...this.counters, lastBlocked: this.counters.lastBlocked && { ...this.counters.lastBlocked } }
  }

  private block(url: string, reason: string): never {
    this.counters.blocked++
    this.counters.lastBlocked = { url, reason, at: new Date().toISOString() }
    throw new EgressBlockedError(url, reason)
  }

  /**
   * GET an allowed URL, following allowed redirects. The caller must consume or
   * destroy the returned body.
   */
  async get(url: string, opts: { headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<TransportResponse> {
    if (!this.allowedUrls.has(url)) this.block(url, 'URL is not in the network manifest')
    let current = new URL(url)
    if (current.protocol !== 'https:') this.block(url, 'only https is allowed')
    this.counters.allowed++

    for (let hop = 0; ; hop++) {
      if (opts.signal?.aborted) throw new Error('download aborted')
      const res = await this.transport(current, opts.headers ?? {}, opts.signal)
      if (!REDIRECT_STATUSES.has(res.status)) return res
      res.destroy()
      const location = res.headers['location']
      if (!location) throw new Error(`redirect from ${current.toString()} without a Location header`)
      if (hop + 1 > this.maxRedirects) throw new Error(`too many redirects (> ${this.maxRedirects}) for ${url}`)
      const next = new URL(location, current)
      if (next.protocol !== 'https:') this.block(next.toString(), 'redirect to a non-https URL')
      if (!this.isRedirectHostAllowed(next.hostname)) this.block(next.toString(), `redirect host ${next.hostname} is not allowed`)
      current = next
    }
  }
}

export interface HttpsTransportOptions {
  /** Extra trusted CA certificates (PEM). Only used by tests with a local server. */
  ca?: string
  timeoutMs?: number
}

/** A single HTTPS GET with Node's https module; never follows redirects. */
export function createHttpsTransport(opts: HttpsTransportOptions = {}): Transport {
  const timeoutMs = opts.timeoutMs ?? 30_000
  return (url, headers, signal) =>
    new Promise((resolve, reject) => {
      if (url.protocol !== 'https:') {
        reject(new Error('httpsTransport only supports https URLs'))
        return
      }
      const req = https.get(
        url,
        { headers: { 'User-Agent': 'aegis-model-downloader', ...headers }, signal, ca: opts.ca },
        (res) => {
          const lower: Record<string, string | undefined> = {}
          for (const [k, v] of Object.entries(res.headers)) lower[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v
          resolve({
            status: res.statusCode ?? 0,
            headers: lower,
            body: res,
            destroy: () => res.destroy(),
          })
        }
      )
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs} ms requesting ${url.host}`)))
      req.on('error', reject)
    })
}

/** Default transport used by the extension and tools. */
export const httpsTransport: Transport = createHttpsTransport()

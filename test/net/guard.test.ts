import { describe, expect, it } from 'vitest'
import { EgressGuard, EgressBlockedError, type Transport, type TransportResponse } from '../../src/net/guard'

const ALLOWED = 'https://huggingface.co/org/model/resolve/abc123/model.onnx'

function response(status: number, headers: Record<string, string> = {}, body = ''): TransportResponse {
  return {
    status,
    headers,
    body: (async function* (): AsyncGenerator<Uint8Array> {
      if (body) yield new TextEncoder().encode(body)
    })(),
    destroy: () => undefined,
  }
}

function recordingTransport(routes: Record<string, TransportResponse>): Transport & { calls: string[] } {
  const calls: string[] = []
  const t = (async (url: URL) => {
    calls.push(url.toString())
    const r = routes[url.toString()]
    if (!r) throw new Error(`unexpected request to ${url.toString()}`)
    return r
  }) as unknown as Transport & { calls: string[] }
  t.calls = calls
  return t
}

function guardWith(transport: Transport): EgressGuard {
  return new EgressGuard({
    allowedUrls: [ALLOWED],
    allowedRedirectHostSuffixes: ['.hf.co', '.huggingface.co'],
    transport,
  })
}

describe('EgressGuard', () => {
  it('allows an exact manifest URL and counts it', async () => {
    const transport = recordingTransport({ [ALLOWED]: response(200, {}, 'ok') })
    const guard = guardWith(transport)
    const res = await guard.get(ALLOWED)
    expect(res.status).toBe(200)
    expect(transport.calls).toEqual([ALLOWED])
    expect(guard.stats()).toMatchObject({ allowed: 1, blocked: 0 })
  })

  it('blocks a URL that is not in the manifest without touching the transport', async () => {
    const transport = recordingTransport({})
    const guard = guardWith(transport)
    await expect(guard.get('https://example.com/upload')).rejects.toBeInstanceOf(EgressBlockedError)
    expect(transport.calls).toEqual([])
    expect(guard.stats().blocked).toBe(1)
    expect(guard.stats().lastBlocked?.url).toBe('https://example.com/upload')
  })

  it('blocks a manifest URL with a different query string or fragment', async () => {
    const guard = guardWith(recordingTransport({}))
    await expect(guard.get(ALLOWED + '?x=1')).rejects.toBeInstanceOf(EgressBlockedError)
    await expect(guard.get(ALLOWED.replace('abc123', 'main'))).rejects.toBeInstanceOf(EgressBlockedError)
  })

  it('blocks plain http even for an allowed host', async () => {
    const guard = new EgressGuard({
      allowedUrls: [ALLOWED.replace('https:', 'http:')],
      allowedRedirectHostSuffixes: [],
      transport: recordingTransport({}),
    })
    await expect(guard.get(ALLOWED.replace('https:', 'http:'))).rejects.toThrow(/https/)
  })

  it('follows an https redirect to an allowed CDN host suffix', async () => {
    const cdn = 'https://cas-bridge.xethub.hf.co/blob/xyz?sig=1'
    const transport = recordingTransport({
      [ALLOWED]: response(302, { location: cdn }),
      [cdn]: response(200, {}, 'bytes'),
    })
    const guard = guardWith(transport)
    const res = await guard.get(ALLOWED)
    expect(res.status).toBe(200)
    expect(transport.calls).toEqual([ALLOWED, cdn])
  })

  it('refuses a redirect to a host outside the suffix list', async () => {
    const evil = 'https://hf.co.evil.example/steal'
    const transport = recordingTransport({ [ALLOWED]: response(302, { location: evil }) })
    const guard = guardWith(transport)
    await expect(guard.get(ALLOWED)).rejects.toBeInstanceOf(EgressBlockedError)
    expect(transport.calls).toEqual([ALLOWED])
  })

  it('refuses a redirect that downgrades to http', async () => {
    const transport = recordingTransport({ [ALLOWED]: response(301, { location: 'http://cdn.hf.co/a' }) })
    await expect(guardWith(transport).get(ALLOWED)).rejects.toBeInstanceOf(EgressBlockedError)
  })

  it('stops after too many redirects', async () => {
    const routes: Record<string, TransportResponse> = { [ALLOWED]: response(302, { location: 'https://a.hf.co/0' }) }
    for (let i = 0; i < 10; i++) routes[`https://a.hf.co/${i}`] = response(302, { location: `https://a.hf.co/${i + 1}` })
    const guard = guardWith(recordingTransport(routes))
    await expect(guard.get(ALLOWED)).rejects.toThrow(/redirects/)
  })

  it('a suffix entry never matches by plain string suffix (no dot boundary)', () => {
    const guard = guardWith(recordingTransport({}))
    expect(guard.isRedirectHostAllowed('cdn.hf.co')).toBe(true)
    expect(guard.isRedirectHostAllowed('hf.co')).toBe(true)
    expect(guard.isRedirectHostAllowed('evilhf.co')).toBe(false)
    expect(guard.isRedirectHostAllowed('hf.co.evil.example')).toBe(false)
  })

  it('reports the destinations it allows', () => {
    const guard = guardWith(recordingTransport({}))
    expect(guard.describe()).toEqual({ urls: [ALLOWED], redirectHostSuffixes: ['.hf.co', '.huggingface.co'] })
  })
})

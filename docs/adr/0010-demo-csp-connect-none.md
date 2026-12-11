# ADR-0010: Website demo enforces `connect-src 'none'`

*   Status: Accepted
*   Date: 2026-12-11

## Context

The website demo lets visitors paste code and run stage-1 + stage-2 in the browser. Saying
"nothing leaves your browser" is only credible if the browser itself forbids it. `connect-src
'self'` would still allow a bug to POST pasted code to our own origin.

## Decision

*   The `/demo` page is served with `Content-Security-Policy: default-src 'none'; script-src 'self'
    'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src
    'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`.
*   Because `connect-src 'none'` also blocks `fetch` of same-origin assets, the ORT WASM binary and the
    ONNX model are bundled as same-origin JavaScript modules (base64) and passed to onnxruntime-web
    via `env.wasm.wasmBinary` with `numThreads = 1` and `proxy = false`; the model is passed to
    `InferenceSession.create` as bytes. They are loaded lazily after first paint.
*   A Playwright test proves the policy: the demo scans correctly, no network request occurs during
    a scan, and attempted `fetch`es to another origin and to the same origin both fail with a
    `securitypolicyviolation` event.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| `connect-src 'self'` | Simple asset loading | Same-origin exfiltration still possible |
| Service worker that blocks requests | Flexible | Bypassable on first load; not a browser-enforced policy |
| **`connect-src 'none'` + script-delivered bytes (chosen)** | Browser-enforced; testable | ~30% larger transfer for base64 (mitigated by Brotli); lazy load needed to protect LCP |

## Consequences

*   The demo cannot use multi-threaded WASM (needs workers and cross-origin isolation); single-thread
    GBM inference is ~0.1 ms per batch, so this costs nothing noticeable.

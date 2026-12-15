# ADR-0010: Website demo enforces `connect-src 'none'`

*   Status: Accepted
*   Date: 2026-12-11; amended 2026-12-14 (second policy), 2026-12-15 (a worker for the 3D deck)

## Context

The website demo lets visitors paste code and run stage-1 + stage-2 in the browser. Saying
"nothing leaves your browser" is only credible if the browser itself forbids it. `connect-src
'self'` would still allow a bug to POST pasted code to our own origin.

## Decision

*   Every page of the site, with the demo on the start page, is served with `Content-Security-Policy: default-src 'none'; script-src 'self'
    'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src
    'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`.
*   Because `connect-src 'none'` also blocks `fetch` of same-origin assets, the ORT WASM binary and the
    ONNX model are bundled as same-origin JavaScript modules (base64) and passed to onnxruntime-web
    via `env.wasm.wasmBinary` with `numThreads = 1` and `proxy = false`; the model is passed to
    `InferenceSession.create` as bytes. They are loaded lazily after first paint.
*   That policy still lets the page load its own pictures and scripts, and an address can carry text:
    `new Image().src = '/x?' + pasted` would reach the server's log. So once runtime and model are
    loaded, and before *Scan* is enabled, the page adds a second policy in a `<meta>` element:
    `default-src 'none'; script-src 'wasm-unsafe-eval'`. The browser applies both, so nothing loads any
    more, from anywhere.
*   A Playwright test proves the policy: the demo scans correctly, no network request occurs during
    a scan, and a `fetch` and a picture, from another origin and from the same one, all fail with a
    `securitypolicyviolation` event.
*   No policy that browsers support covers a navigation (`location.href = …`). The website says what is
    blocked and does not claim more.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| `connect-src 'self'` | Simple asset loading | Same-origin exfiltration still possible |
| Service worker that blocks requests | Flexible | Bypassable on first load; not a browser-enforced policy |
| Demo in a sandboxed frame | Also stops a navigation of the page, though not of the frame itself | Opaque origin: own loading, styling and test set-up |
| **`connect-src 'none'` + script-delivered bytes (chosen)** | Browser-enforced; testable | ~30% larger transfer for base64 (mitigated by Brotli); lazy load needed to protect LCP |

## Consequences

*   Everything the demo needs is loaded before *Scan* is enabled. Nothing can be loaded later.
*   The demo cannot use multi-threaded WASM (needs workers and cross-origin isolation); single-thread
    GBM inference is ~0.1 ms per batch, so this costs nothing noticeable.

## Amendment 2026-12-15: a worker for the 3D deck

The start page draws a deck of cards in three dimensions. Starting WebGL and uploading the cards
blocked the page for about a second on a slow phone, so the drawing moved to a module worker on a
canvas handed over with `transferControlToOffscreen()`. The pages outside the account pages
(ADR-0015) are therefore served with `worker-src 'self'` instead of `worker-src 'none'`; everything
else in the policy is unchanged.

This opens no way out. A worker gets the policy of its own script, and that script is served from
this site with the same headers: `connect-src 'none'`, no pictures from anywhere else. The worker
receives the cards and the painted paper from the page and sends back only "ready" or "fail". The
second policy that the demo adds still stops every load after the scanner has arrived, a new worker
included. The demo itself still runs without a worker.

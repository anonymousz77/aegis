/**
 * Forbids every further load on this page (ADR-0010). The policy the site is
 * served with already refuses connections, but it has to let the page load its own
 * pictures and scripts, and the address of a picture can carry text. Once the scanner
 * is here nothing else is needed. Policies only add up, so no script can undo this.
 */
const POLICY = "default-src 'none'; script-src 'wasm-unsafe-eval'"

let sealed: Promise<void> | undefined

async function forbid(): Promise<void> {
  // What the page would have loaded later, when scrolled to, has to come now.
  const pictures = [...document.images].filter((img) => !img.complete)
  await Promise.all([
    document.fonts.ready,
    ...pictures.map((img) => {
      const done = new Promise((resolve) => ['load', 'error'].forEach((type) => img.addEventListener(type, resolve, { once: true })))
      img.loading = 'eager'
      return done
    }),
  ])
  const meta = document.createElement('meta')
  meta.httpEquiv = 'Content-Security-Policy'
  meta.content = POLICY
  document.head.append(meta)
}

export const seal = (): Promise<void> => (sealed ??= forbid())

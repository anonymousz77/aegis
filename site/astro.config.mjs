import sitemap from '@astrojs/sitemap'
import { defineConfig } from 'astro/config'

export default defineConfig({
  site: process.env.SITE_URL ?? 'https://aegis-secretscan.vercel.app',
  // As the server does: /docs/install, not /docs/install/.
  trailingSlash: 'never',
  // The account pages are for the people who use them, not for search engines.
  integrations: [sitemap({ filter: (page) => !/\/(signin|signup|forgot|reset|dashboard|account)$/.test(page) })],
  // The policy in vercel.json allows no inline script or style (ADR-0010).
  // Highlighting would need inline styles, which the policy forbids.
  markdown: { syntaxHighlight: false },
  build: { inlineStylesheets: 'never' },
  // The 3D deck draws in a module worker (src/scripts/deck-worker.ts).
  vite: { build: { assetsInlineLimit: 0 }, worker: { format: 'es' } },
  devToolbar: { enabled: false },
})

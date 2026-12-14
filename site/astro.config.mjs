import sitemap from '@astrojs/sitemap'
import { defineConfig } from 'astro/config'

export default defineConfig({
  site: process.env.SITE_URL ?? 'https://aegis-secretscan.vercel.app',
  // As the server does: /docs/install, not /docs/install/.
  trailingSlash: 'never',
  integrations: [sitemap()],
  // The policy in vercel.json allows no inline script or style (ADR-0010).
  // Highlighting would need inline styles, which the policy forbids.
  markdown: { syntaxHighlight: false },
  build: { inlineStylesheets: 'never' },
  vite: { build: { assetsInlineLimit: 0 } },
  devToolbar: { enabled: false },
})

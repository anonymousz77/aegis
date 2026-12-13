import sitemap from '@astrojs/sitemap'
import { defineConfig } from 'astro/config'

export default defineConfig({
  site: process.env.SITE_URL ?? 'https://aegis-secretscan.vercel.app',
  integrations: [sitemap()],
  // The policy in vercel.json allows no inline script or style (ADR-0010).
  build: { inlineStylesheets: 'never' },
  vite: { build: { assetsInlineLimit: 0 } },
  devToolbar: { enabled: false },
})

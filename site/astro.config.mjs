import sitemap from '@astrojs/sitemap'
import { defineConfig } from 'astro/config'

/** Code blocks scroll sideways on a phone, so the keyboard must reach them. */
const focusableCode = () => (tree) => {
  const visit = (node) => {
    if (node.tagName === 'pre') node.properties = { ...node.properties, tabIndex: 0 }
    node.children?.forEach(visit)
  }
  visit(tree)
}

export default defineConfig({
  site: process.env.SITE_URL ?? 'https://aegis-secretscan.vercel.app',
  integrations: [sitemap()],
  // The policy in vercel.json allows no inline script or style (ADR-0010).
  // Highlighting would need inline styles, which the policy forbids.
  markdown: { syntaxHighlight: false, rehypePlugins: [focusableCode] },
  build: { inlineStylesheets: 'never' },
  vite: { build: { assetsInlineLimit: 0 } },
  devToolbar: { enabled: false },
})

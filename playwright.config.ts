import { defineConfig } from '@playwright/test'

/** Renders the extension's webview in Chromium, the engine VS Code uses. No server: files are served from disk by the test. */
export default defineConfig({
  testDir: 'test/ui',
  testMatch: '*.spec.ts',
  outputDir: '.playwright-out',
  workers: 2,
  reporter: [['list']],
  use: { browserName: 'chromium' },
})

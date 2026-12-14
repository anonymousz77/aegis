import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'test',
  workers: 2,
  timeout: 60_000,
  reporter: 'list',
  use: { baseURL: 'http://localhost:4311' },
  webServer: { command: 'node scripts/serve.mjs', url: 'http://localhost:4311', reuseExistingServer: !process.env.CI },
})

import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  resolve: {
    alias: {
      vscode: path.resolve(__dirname, 'test/__mocks__/vscode.ts'),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/e2e/**', 'node_modules/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Entry-point shims exercised by the VS Code integration suite instead.
      exclude: ['src/tools/**'],
      reporter: ['text-summary', 'json-summary', 'lcov'],
      thresholds: {
        lines: 80,
        functions: 80,
        'src/core/**': { lines: 90, functions: 90 },
        'src/net/**': { lines: 90, functions: 90 },
      },
    },
  },
})

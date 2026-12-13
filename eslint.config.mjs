// @ts-check
import { includeIgnoreFile } from '@eslint/compat'
import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import { fileURLToPath } from 'node:url'

const NET = 'Only src/net/** may use the network (ADR-0008).'
const PORTABLE = 'src/core must stay portable: no VS Code, filesystem or process APIs (ADR-0014).'

const networkModules = [
  'http',
  'https',
  'http2',
  'net',
  'tls',
  'dgram',
  'dns',
  'undici',
  'node:http',
  'node:https',
  'node:http2',
  'node:net',
  'node:tls',
  'node:dgram',
  'node:dns',
  'node:dns/promises',
].map((name) => ({ name, message: NET }))

const hostModules = [
  'vscode',
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
  'child_process',
  'node:child_process',
  'worker_threads',
  'node:worker_threads',
].map((name) => ({ name, message: PORTABLE }))

const networkGlobals = ['fetch', 'WebSocket', 'XMLHttpRequest']

export default defineConfig(
  // Everything git ignores (build output, caches, test artifacts), plus sub-projects with their own linters.
  includeIgnoreFile(fileURLToPath(new URL('.gitignore', import.meta.url)), 'Imported .gitignore patterns'),
  { ignores: ['site/**', 'ml/**', 'cli/dist/**'] },
  {
    files: ['**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/explicit-function-return-type': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-console': 'error',
    },
  },
  {
    // Every module except the guard: no network APIs (ADR-0008).
    files: ['src/**/*.ts'],
    ignores: ['src/net/**'],
    rules: {
      'no-restricted-imports': ['error', { paths: networkModules }],
      'no-restricted-globals': ['error', ...networkGlobals.map((name) => ({ name, message: NET }))],
      'no-restricted-properties': [
        'error',
        ...['globalThis', 'window', 'self', 'global'].flatMap((object) =>
          networkGlobals.map((property) => ({ object, property, message: NET }))
        ),
      ],
    },
  },
  {
    // The portable core additionally stays free of host APIs (ADR-0014).
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [...networkModules, ...hostModules] }],
    },
  },
  {
    // The search page runs in a browser sandbox.
    files: ['src/webview/**/*.ts'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: ['test/**/*.ts'],
    rules: {
      'no-console': 'off',
      '@typescript-eslint/no-require-imports': 'off',
    },
  }
)

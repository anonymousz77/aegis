import { describe, expect, it, beforeEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as vscode from 'vscode'
import { FULL_SCAN_BYTES, MAX_SCAN_BYTES } from '../../src/core/coverage'
import { createMockTextDocument, resetMockConfig, setMockConfig } from '../__mocks__/vscode'
import { ConfigService } from '../../src/extension/config'
import { SecretsDiagnosticProvider } from '../../src/extension/diagnostics/provider'
import { FAKE_AWS_KEY, FAKE_STRIPE_TEST_KEY } from '../helpers/fakeSecrets'

function latestCollection(): {
  get: (uri: { toString(): string }) => vscode.Diagnostic[] | undefined
  dispose: () => void
} {
  const results = vi.mocked(vscode.languages.createDiagnosticCollection).mock.results
  return results[results.length - 1]!.value
}

describe('SecretsDiagnosticProvider', () => {
  beforeEach(() => {
    resetMockConfig()
    vi.clearAllMocks()
  })

  it('scans a document and creates a HIGH diagnostic for a fake AWS key', async () => {
    const provider = new SecretsDiagnosticProvider(new ConfigService())
    const doc = createMockTextDocument(`const awsAccessKeyId = "${FAKE_AWS_KEY}"`, '/repo/src/config.ts')

    await provider.scanDocument(doc)

    const diagnostics = latestCollection().get(doc.uri)
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics![0].severity).toBe(vscode.DiagnosticSeverity.Error)
    expect(diagnostics![0].message).toContain('AWS Access Key')
    expect(provider.findingsFor(doc.uri)).toHaveLength(1)
  })

  it('filters out findings below the configured severity threshold', async () => {
    setMockConfig({ secretsSeverityThreshold: 'high' })
    const provider = new SecretsDiagnosticProvider(new ConfigService())
    // stripe-test-key is a MEDIUM-tier rule match — below a 'high' threshold.
    const doc = createMockTextDocument(
      `const key = "${FAKE_STRIPE_TEST_KEY}"`,
      '/repo/src/config.ts'
    )

    await provider.scanDocument(doc)

    expect(latestCollection().get(doc.uri)).toHaveLength(0)
    expect(provider.findingsFor(doc.uri)).toHaveLength(0)
  })

  it('checks a large document with the vendor rules only, and a huge one not at all', async () => {
    const random = 'kX9vQ2mZ7pL4wR8tY3nB6cF1'
    const text = `const awsAccessKeyId = "${FAKE_AWS_KEY}"\nconst x = "${random}"\n`
    const provider = new SecretsDiagnosticProvider(new ConfigService())
    const scan = async (size: number): Promise<Array<string | null>> => {
      const doc = createMockTextDocument(text.padEnd(size), `/repo/src/${size}.ts`)
      await provider.scanDocument(doc)
      return provider.findingsFor(doc.uri).map((f) => f.ruleId)
    }
    expect(await scan(0)).toEqual(['aws-access-token', null])
    expect(await scan(FULL_SCAN_BYTES + 1)).toEqual(['aws-access-token'])
    expect(await scan(MAX_SCAN_BYTES + 1)).toEqual([])
  })

  it('keeps the vendor rules when the model fails', async () => {
    const onError = vi.fn()
    const broken = { meta: {} as never, scorer: { scoreRaw: async (): Promise<Float32Array> => Promise.reject(new Error('boom')) } }
    const provider = new SecretsDiagnosticProvider(new ConfigService(), async () => broken, onError)
    const doc = createMockTextDocument(`const awsAccessKeyId = "${FAKE_AWS_KEY}"`, '/repo/src/a.ts')
    await provider.scanDocument(doc)
    expect(provider.findingsFor(doc.uri)).toHaveLength(1)
    expect(onError).toHaveBeenCalledOnce()
  })

  it('skips non-file-scheme documents', async () => {
    const provider = new SecretsDiagnosticProvider(new ConfigService())
    const doc = {
      uri: { scheme: 'git', toString: (): string => 'git://repo/config.ts', fsPath: '/repo/config.ts' },
      getText: (): string => `const awsAccessKeyId = "${FAKE_AWS_KEY}"`,
      positionAt: vi.fn(),
      offsetAt: vi.fn(),
    }

    await provider.scanDocument(doc as unknown as vscode.TextDocument)

    expect(provider.findingsFor(doc.uri as unknown as vscode.Uri)).toHaveLength(0)
  })

  it('dispose() clears the collection and stored findings', async () => {
    const provider = new SecretsDiagnosticProvider(new ConfigService())
    const doc = createMockTextDocument(`const awsAccessKeyId = "${FAKE_AWS_KEY}"`, '/repo/src/config.ts')
    await provider.scanDocument(doc)

    provider.dispose()

    expect(latestCollection().dispose).toHaveBeenCalled()
    expect(provider.findingsFor(doc.uri)).toHaveLength(0)
  })

  it('honours an aegis-allow marker by default and tags diagnostics with the rule id', async () => {
    const provider = new SecretsDiagnosticProvider(new ConfigService())
    const allowed = createMockTextDocument(`const awsAccessKeyId = "${FAKE_AWS_KEY}" // aegis-allow`, '/repo/src/a.ts')
    await provider.scanDocument(allowed)
    expect(latestCollection().get(allowed.uri)).toEqual([])
    const plain = createMockTextDocument(`const awsAccessKeyId = "${FAKE_AWS_KEY}"`, '/repo/src/b.ts')
    await provider.scanDocument(plain)
    expect(latestCollection().get(plain.uri)![0].code).toBe('aws-access-token')
  })

  it('applies the injected suppression (baseline / allowlist) to every finding', async () => {
    const suppress = vi.fn(() => true)
    const provider = new SecretsDiagnosticProvider(new ConfigService(), async () => null, () => undefined, suppress)
    const doc = createMockTextDocument(`const awsAccessKeyId = "${FAKE_AWS_KEY}"`, '/repo/src/c.ts')
    await provider.scanDocument(doc)
    expect(suppress).toHaveBeenCalledOnce()
    expect(provider.findingsFor(doc.uri)).toEqual([])
  })

  it('keeps workspace-scan results when a document closes, re-reading the file from disk', async () => {
    fs.mkdirSync(path.join(process.cwd(), '.vitest-tmp'), { recursive: true })
    const dir = fs.mkdtempSync(path.join(process.cwd(), '.vitest-tmp', 'prov-'))
    try {
      const file = path.join(dir, 'a.ts')
      const text = `const awsAccessKeyId = "${FAKE_AWS_KEY}"`
      fs.writeFileSync(file, text)
      const provider = new SecretsDiagnosticProvider(new ConfigService())
      const uri = vscode.Uri.file(file)
      await provider.scanText(uri, text) // workspace scan
      const doc = createMockTextDocument('const unsaved = 1', file)
      await provider.scanDocument(doc)
      expect(provider.findingsFor(uri)).toHaveLength(0)
      await provider.documentClosed(uri)
      expect(provider.findingsFor(uri)).toHaveLength(1)

      const other = createMockTextDocument(text, path.join(dir, 'only-open.ts'))
      await provider.scanDocument(other)
      await provider.documentClosed(other.uri)
      expect(provider.findingsFor(other.uri)).toHaveLength(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scans text that is not open in an editor (workspace scan), computing positions itself', async () => {
    const provider = new SecretsDiagnosticProvider(new ConfigService())
    const uri = vscode.Uri.file('/repo/src/disk.ts')
    const { findings } = await provider.scanText(uri, `\n\nconst awsAccessKeyId = "${FAKE_AWS_KEY}"`)
    expect(findings).toBe(1)
    const [d] = latestCollection().get(uri)!
    expect(d.range.start).toEqual(new vscode.Position(2, 24))
  })
})

describe('SecretsDiagnosticProvider with stage-2', () => {
  beforeEach(() => {
    resetMockConfig()
    vi.clearAllMocks()
  })

  const meta = {
    schema_version: 0,
    feature_names: [],
    input: 'input',
    output: 'probabilities',
    calibration: { method: 'isotonic' as const, x: [0, 1], y: [0, 1] },
    threshold: 0.5,
    threshold_high: 0.9,
    sha256: '',
    bytes: 0,
  }

  it('reports a model finding with its confidence in the diagnostic message', async () => {
    const scorer = { scoreRaw: async (_f: Float32Array, rows: number): Promise<Float32Array> => new Float32Array(rows).fill(0.95) }
    const provider = new SecretsDiagnosticProvider(new ConfigService(), async () => ({ meta, scorer }))
    const doc = createMockTextDocument('const blob = "OcTwS8iXowpn3whZ4VdyCttBi0hvP2Q"', '/repo/src/a.ts')
    await provider.scanDocument(doc)
    const d = latestCollection().get(doc.uri)!
    expect(d).toHaveLength(1)
    expect(d[0].message).toContain('Possible credential of an unknown vendor (ML confidence 95%)')
    expect(d[0].severity).toBe(vscode.DiagnosticSeverity.Error)
  })

  it('falls back to stage-1 for the scan when the scorer throws, and reports the error', async () => {
    const onError = vi.fn()
    const scorer = { scoreRaw: async (): Promise<Float32Array> => Promise.reject(new Error('boom')) }
    const provider = new SecretsDiagnosticProvider(new ConfigService(), async () => ({ meta, scorer }), onError)
    const doc = createMockTextDocument(`const awsAccessKeyId = "${FAKE_AWS_KEY}"`, '/repo/src/config.ts')
    await provider.scanDocument(doc)
    expect(onError).toHaveBeenCalledOnce()
    expect(latestCollection().get(doc.uri)).toHaveLength(1)
  })

  it('drops the result of a scan superseded by a newer one', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => (release = r))
    let calls = 0
    const slow = async (): Promise<null> => {
      calls++
      if (calls === 1) await gate
      return null
    }
    const provider = new SecretsDiagnosticProvider(new ConfigService(), slow)
    const first = createMockTextDocument(`const awsAccessKeyId = "${FAKE_AWS_KEY}"`, '/repo/src/race.ts', 1)
    const second = createMockTextDocument('const nothing = 1', '/repo/src/race.ts', 2)
    const p1 = provider.scanDocument(first)
    await provider.scanDocument(second)
    release()
    await p1
    expect(provider.findingsFor(second.uri)).toHaveLength(0)
  })

  function gatedProvider(): { provider: SecretsDiagnosticProvider; release: () => void } {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => (release = r))
    let calls = 0
    const slow = async (): Promise<null> => {
      if (++calls === 1) await gate
      return null
    }
    return { provider: new SecretsDiagnosticProvider(new ConfigService(), slow), release: () => release() }
  }

  it('drops an in-flight result once the document grows past the size cap', async () => {
    const { provider, release } = gatedProvider()
    const first = createMockTextDocument(`const awsAccessKeyId = "${FAKE_AWS_KEY}"`, '/repo/src/big.ts', 1)
    const huge = createMockTextDocument('x'.repeat(MAX_SCAN_BYTES + 1), '/repo/src/big.ts', 2)
    const p1 = provider.scanDocument(first)
    await provider.scanDocument(huge)
    release()
    await p1
    expect(provider.findingsFor(first.uri)).toHaveLength(0)
    expect(latestCollection().get(first.uri)).toBeUndefined()
  })

  it('drops an in-flight result after the document is closed and reopened', async () => {
    const { provider, release } = gatedProvider()
    const first = createMockTextDocument(`const awsAccessKeyId = "${FAKE_AWS_KEY}"`, '/repo/src/reopen.ts', 1)
    const p1 = provider.scanDocument(first)
    provider.clear(first.uri)
    await provider.scanDocument(createMockTextDocument('const nothing = 1', '/repo/src/reopen.ts', 1))
    release()
    await p1
    expect(provider.findingsFor(first.uri)).toHaveLength(0)
  })
})

import { describe, expect, it, beforeEach, vi } from 'vitest'
import { createMockTextDocument, resetMockConfig } from '../__mocks__/vscode'
import { ConfigService } from '../../src/extension/config'
import { SecretsDiagnosticProvider } from '../../src/extension/diagnostics/provider'
import { SecretsHoverProvider, renderFindingMarkdown } from '../../src/extension/diagnostics/hover'
import { headline, type Finding } from '../../src/core/secrets/pipeline'
import { FAKE_AWS_KEY } from '../helpers/fakeSecrets'

describe('SecretsHoverProvider', () => {
  beforeEach(() => {
    resetMockConfig()
    vi.clearAllMocks()
  })

  it('returns a Hover with rule/vendor, masked preview, signals and the decision source when hovering a flagged range', async () => {
    const diagnosticsProvider = new SecretsDiagnosticProvider(new ConfigService())
    const hoverProvider = new SecretsHoverProvider(diagnosticsProvider)
    const text = `const fakeAwsKey = "${FAKE_AWS_KEY}"`
    const doc = createMockTextDocument(text, '/repo/src/config.ts')
    await diagnosticsProvider.scanDocument(doc)

    const insidePosition = doc.positionAt(text.indexOf(FAKE_AWS_KEY) + 2)
    const hover = hoverProvider.provideHover(doc, insidePosition)

    expect(hover).toBeDefined()
    // Real @types/vscode types Hover.contents as an array; our mock (used at
    // runtime here) stores the single MarkdownString we actually passed in —
    // cast through unknown to assert against the mock's real runtime shape.
    const md = hover!.contents as unknown as { value: string }
    expect(md.value).toContain('AWS Access Key')
    expect(md.value).toContain('AK••')
    expect(md.value).toContain('identifier_hint')
    expect(md.value).toContain('Vendor rule match')
  })

  it('returns undefined when hovering a position with no finding', async () => {
    const diagnosticsProvider = new SecretsDiagnosticProvider(new ConfigService())
    const hoverProvider = new SecretsHoverProvider(diagnosticsProvider)
    const text = 'function add(a, b) { return a + b }'
    const doc = createMockTextDocument(text, '/repo/src/config.ts')
    await diagnosticsProvider.scanDocument(doc)

    const hover = hoverProvider.provideHover(doc, doc.positionAt(5))

    expect(hover).toBeUndefined()
  })
})

describe('renderFindingMarkdown (redaction)', () => {
  it('never includes the raw secret value in the rendered markdown', async () => {
    const rawValue = FAKE_AWS_KEY
    const finding: Finding = {
      ruleId: 'aws-access-token',
      vendor: 'AWS Access Key ID',
      severity: 'high',
      startOffset: 0,
      endOffset: rawValue.length,
      maskedPreview: 'AK••••••••••••••••OP',
      signals: [],
    }

    const md = renderFindingMarkdown(finding)

    expect(md.value).not.toContain(rawValue)
  })
})

describe('headline', () => {
  const finding = { severity: 'high', startOffset: 0, endOffset: 10, maskedPreview: 'ab', signals: [] } as const

  it('reads as a sentence for a rule, for the model and for the entropy check', () => {
    const say = (f: Pick<Finding, 'ruleId' | 'vendor' | 'source'>): string => headline({ ...finding, signals: [], ...f })
    expect(say({ ruleId: 'github-pat', vendor: 'GitHub Personal Access Token', source: 'rule' })).toBe('Possible GitHub Personal Access Token')
    expect(say({ ruleId: null, vendor: 'Credential of an unknown vendor', source: 'model' })).toBe('Possible credential of an unknown vendor')
    expect(say({ ruleId: null, vendor: 'Random-looking hex string', source: 'entropy' })).toBe('Possible credential: random-looking hex string')
  })
})

describe('renderFindingMarkdown decision source', () => {
  const base: Finding = {
    ruleId: null,
    vendor: 'Credential of an unknown vendor',
    severity: 'high',
    startOffset: 0,
    endOffset: 10,
    maskedPreview: 'ab••••yz',
    signals: [],
  }

  it('shows the stage-2 probability when the model decided', () => {
    expect(renderFindingMarkdown({ ...base, source: 'model', probability: 0.9731 }).value).toContain('ML confidence: 97.3%')
  })

  it('says the entropy rule decided when stage-2 was unavailable', () => {
    expect(renderFindingMarkdown({ ...base, source: 'entropy' }).value).toContain('ML confidence unavailable')
  })
})

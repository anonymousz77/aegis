import { describe, expect, it } from 'vitest'
import * as vscode from 'vscode'
import { createMockTextDocument } from '../__mocks__/vscode'
import { SecretCodeActionProvider } from '../../src/extension/codeActions'

const KEY = ['sk', '_live_', 'Q'.repeat(24)].join('')

function diagnosticFor(doc: vscode.TextDocument, token: string, code = 'stripe-secret'): vscode.Diagnostic {
  const start = doc.getText().indexOf(token)
  const d = new vscode.Diagnostic(
    new vscode.Range(doc.positionAt(start), doc.positionAt(start + token.length)),
    'Possible Stripe key',
    vscode.DiagnosticSeverity.Error
  )
  d.source = 'Aegis'
  d.code = code
  return d
}

function actions(doc: vscode.TextDocument, diagnostics: vscode.Diagnostic[]): vscode.CodeAction[] {
  const provider = new SecretCodeActionProvider()
  return provider.provideCodeActions(doc, diagnostics[0].range, { diagnostics } as unknown as vscode.CodeActionContext)
}

describe('SecretCodeActionProvider', () => {
  it('offers move-to-env (preferred), allow here, allowlist and baseline for a quoted literal', () => {
    const doc = createMockTextDocument(`const a = 1\n  const stripeKey = "${KEY}"\n`, '/repo/src/pay.ts')
    const d = diagnosticFor(doc, KEY)
    const list = actions(doc, [d])
    expect(list.map((a) => a.title)).toEqual([
      'Move to environment variable STRIPE_KEY (.env)',
      'Allow here (aegis-allow-next-line)',
      'Allow this value everywhere (allowlist)',
      'Add to baseline',
    ])
    expect(list[0].isPreferred).toBe(true)
    const start = doc.getText().indexOf(KEY)
    expect(list[0].command).toMatchObject({ command: 'aegis.moveToEnv', arguments: [doc.uri, start, start + KEY.length, 'stripe-secret'] })
    const edit = list[1].edit as unknown as { edits: Array<{ position: vscode.Position; text: string }> }
    expect(edit.edits[0]).toMatchObject({ position: new vscode.Position(1, 0), text: '  // aegis-allow-next-line\n' })
    expect(list[3].command).toMatchObject({ command: 'aegis.addToBaseline' })
  })

  it('passes null as the rule id for generic findings and keeps CRLF line endings', () => {
    const doc = createMockTextDocument(`x = 1\r\ntoken = '${KEY}'\r\n`, '/repo/app.py', 1, 'python')
    const d = diagnosticFor(doc, KEY, 'generic')
    const list = actions(doc, [d])
    expect(list[0].title).toBe('Move to environment variable TOKEN (.env)')
    expect(list[0].command?.arguments?.[3]).toBeNull()
    const edit = list[1].edit as unknown as { edits: Array<{ text: string }> }
    expect(edit.edits[0].text).toBe('# aegis-allow-next-line\r\n')
  })

  it('does not offer move-to-env for a secret embedded in a larger string, or in data files', () => {
    const embedded = createMockTextDocument(`const url = "https://u:${KEY}@host"\n`, '/repo/a.ts')
    expect(actions(embedded, [diagnosticFor(embedded, KEY)]).map((a) => a.title)).not.toContain(
      expect.stringMatching(/^Move to environment variable/)
    )
    const json = createMockTextDocument(`{ "key": "${KEY}" }\n`, '/repo/a.json', 1, 'json')
    expect(actions(json, [diagnosticFor(json, KEY)]).map((a) => a.title)).toEqual([
      'Allow this value everywhere (allowlist)',
      'Add to baseline',
    ])
  })

  it('ignores diagnostics from other sources', () => {
    const doc = createMockTextDocument(`const k = "${KEY}"\n`, '/repo/a.ts')
    const d = diagnosticFor(doc, KEY)
    d.source = 'eslint'
    expect(actions(doc, [d])).toEqual([])
  })
})

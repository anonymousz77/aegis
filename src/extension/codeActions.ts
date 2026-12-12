/**
 * Quick-fixes on Aegis diagnostics (DESIGN "Developer workflow"): move the
 * value to an environment variable, allow it on this line, allow it
 * everywhere (allowlist), or accept it into the baseline. Edits that touch
 * other files (.env, .gitignore, the fingerprint files) run as commands.
 */
import * as vscode from 'vscode'
import { allowNextLineComment, envAccess, envVarName, literalSpan } from './quickfix'

export const MOVE_TO_ENV = 'aegis.moveToEnv'
export const ADD_TO_BASELINE = 'aegis.addToBaseline'
export const ALLOW_EVERYWHERE = 'aegis.allowEverywhere'

export class SecretCodeActionProvider implements vscode.CodeActionProvider {
  static readonly kinds = [vscode.CodeActionKind.QuickFix]

  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const out: vscode.CodeAction[] = []
    const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'
    for (const d of context.diagnostics) {
      if (d.source !== 'Aegis') continue
      const start = document.offsetAt(d.range.start)
      const end = document.offsetAt(d.range.end)
      const ruleId = d.code === undefined || d.code === 'generic' ? null : String(d.code)
      const args = [document.uri, start, end, ruleId]
      const line = document.lineAt(d.range.start.line).text
      const col = d.range.start.character
      const colEnd = d.range.end.line === d.range.start.line ? d.range.end.character : line.length

      const name = envVarName(line, col, new Set())
      const movable = (literalSpan(line, col, colEnd) !== null || document.languageId === 'shellscript') && envAccess(document.languageId, name) !== null
      if (movable) {
        const move = new vscode.CodeAction(`Move to environment variable ${name} (.env)`, vscode.CodeActionKind.QuickFix)
        move.command = { command: MOVE_TO_ENV, title: move.title, arguments: args }
        move.diagnostics = [d]
        move.isPreferred = true
        out.push(move)
      }

      const comment = allowNextLineComment(document.languageId, /^\s*/.exec(line)?.[0] ?? '')
      if (comment !== null) {
        const allow = new vscode.CodeAction('Allow here (aegis-allow-next-line)', vscode.CodeActionKind.QuickFix)
        allow.edit = new vscode.WorkspaceEdit()
        allow.edit.insert(document.uri, new vscode.Position(d.range.start.line, 0), `${comment}${eol}`)
        allow.diagnostics = [d]
        out.push(allow)
      }

      const everywhere = new vscode.CodeAction('Allow this value everywhere (allowlist)', vscode.CodeActionKind.QuickFix)
      everywhere.command = { command: ALLOW_EVERYWHERE, title: everywhere.title, arguments: args }
      everywhere.diagnostics = [d]
      out.push(everywhere)

      const baseline = new vscode.CodeAction('Add to baseline', vscode.CodeActionKind.QuickFix)
      baseline.command = { command: ADD_TO_BASELINE, title: baseline.title, arguments: args }
      baseline.diagnostics = [d]
      out.push(baseline)
    }
    return out
  }
}

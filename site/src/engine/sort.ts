import { CREDENTIAL_IDENTIFIER } from '../../../src/core/secrets/candidates'
import { containsDowngradeKeyword, identifierHint, isCommentLine, isTestFilePath } from '../../../src/core/secrets/contextFeatures'
import { isHighEntropy } from '../../../src/core/secrets/entropy'
import { maskPreview, scan, scanRules, type Finding } from '../../../src/core/secrets/pipeline'
import { decide, scoreCandidates, type Stage2Model } from '../../../src/core/secrets/stage2'

/**
 * Runs the shipped detector over a text and describes every string it looked
 * at as one edge-notched card. The decision is the extension's own code; only
 * the description is written here.
 */

import { POSITIONS } from './positions'

export { POSITIONS }

export interface Card {
  start: number
  end: number
  line: number
  /** Two characters on each side; the rest is never put on a card. */
  preview: string
  /** One entry per POSITIONS: true is an open notch, false a closed hole. */
  marks: boolean[]
  /** Worth a warning: nothing holds the card on the needle. What the editor hides by default (low severity) stays. */
  falls: boolean
  source: Finding['source'] | null
  kind: string | null
  severity: Finding['severity'] | null
  /** Calibrated probability of being a credential; null without the model. */
  probability: number | null
  /** The shape of the string, for the words about it. Never the string itself. */
  looks: Looks
  /** The name the string is given in the code, as in `apiKey = …`; null where it has none. */
  name: string | null
}

export type Looks = 'uuid' | 'commit' | 'sha256' | 'md5' | 'integrity' | 'hex' | 'jwt' | 'url' | 'pem' | 'base64' | 'text'

/** What a string is shaped like. Hashes and IDs first, as the scanner reads them. */
export function looksLike(token: string): Looks {
  if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(token)) return 'uuid'
  if (/^(sha\d{3}|md5)-/i.test(token)) return 'integrity'
  if (/^[0-9a-f]{40}$/i.test(token)) return 'commit'
  if (/^[0-9a-f]{64}$/i.test(token)) return 'sha256'
  if (/^[0-9a-f]{32}$/i.test(token)) return 'md5'
  if (/^[0-9a-f]{7,}$/i.test(token)) return 'hex'
  if (/-----BEGIN/.test(token)) return 'pem'
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(token)) return 'jwt'
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) return 'url'
  if (/^[A-Za-z0-9+/_-]{16,}={0,2}$/.test(token) && /\d/.test(token) && /[a-z]/.test(token) && /[A-Z]/.test(token)) return 'base64'
  return 'text'
}

/** A name from the code fit to print: no control characters, at most 40 characters. */
function printable(name: string | null): string | null {
  // eslint-disable-next-line no-control-regex
  const clean = name?.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 40)
  return clean || null
}

export interface Sorted {
  cards: Card[]
  /** Whether the stage-2 model decided, or only the stage-1 rules and entropy. */
  withModel: boolean
  /** Strings over the limit per file, which the model did not see. */
  notScored: number
}

const HASH_OR_ID = /^([0-9a-f]{7,}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|(sha\d{3}|md5)-.*)$/i

export async function sortText(text: string, filePath: string, model: Stage2Model | null): Promise<Sorted> {
  const rules = scanRules(text, { filePath })
  let notScored = 0
  const scored = model ? await scoreCandidates(text, filePath, model, (n) => (notScored = n)) : []
  const findings = model ? decide(text, { filePath }, rules, scored, model.meta) : scan(text, { filePath })

  const spans: Array<{ start: number; end: number; probability: number | null; finding: Finding | null }> = findings.map((f) => ({
    start: f.startOffset,
    end: f.endOffset,
    probability: f.probability ?? null,
    finding: f,
  }))
  for (const c of [...scored].sort((a, b) => b.probability - a.probability)) {
    if (spans.some((s) => c.start < s.end && s.start < c.end)) continue
    spans.push({ start: c.start, end: c.end, probability: c.probability, finding: null })
  }

  const cards = spans
    .sort((a, b) => a.start - b.start)
    .map(({ start, end, probability, finding }): Card => {
      const token = text.slice(start, end)
      const name = identifierHint(text, start)
      const lineStart = text.lastIndexOf('\n', start - 1) + 1
      const lineEnd = text.indexOf('\n', start)
      const flag: Record<(typeof POSITIONS)[number]['key'], boolean> = {
        format: finding?.source === 'rule',
        name: name !== null && CREDENTIAL_IDENTIFIER.test(name),
        random: isHighEntropy(token),
        shape: HASH_OR_ID.test(token),
        example:
          isTestFilePath(filePath) ||
          containsDowngradeKeyword(token) ||
          (name !== null && containsDowngradeKeyword(name)) ||
          (finding?.signals ?? []).some((s) => s === 'known_example_value' || s === 'placeholder_password'),
        comment: isCommentLine(text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd)),
      }
      return {
        start,
        end,
        line: text.slice(0, start).split('\n').length,
        preview: finding?.maskedPreview ?? maskPreview(token),
        marks: POSITIONS.map((p) => flag[p.key]),
        falls: finding !== null && finding.severity !== 'low',
        source: finding?.source ?? null,
        kind: finding?.source === 'rule' ? finding.vendor : null,
        severity: finding?.severity ?? null,
        probability,
        looks: looksLike(token),
        name: printable(name),
      }
    })
  return { cards, withModel: model !== null, notScored }
}

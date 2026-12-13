import { describe, expect, it } from 'vitest'
import { extractCandidates } from '../../src/core/secrets/candidates'
import { featurize } from '../../src/core/secrets/features'
import { scan, scanRules } from '../../src/core/secrets/pipeline'

/**
 * A scanned repository may be hostile: no input may make the time grow with the
 * square of its length. Each piece is repeated to the size below, where a
 * quadratic step takes far longer than the limit and a linear one milliseconds.
 */
const SIZE = 1_000_000
const LIMIT_MS = 4_000

const HEX = '0123456789abcdef'
const PIECES: Record<string, string> = {
  'name=value chains': 'a=b=',
  'colons': 'a:',
  'equals signs': '=',
  'URL beginnings': '://a:',
  'URLs with a user': 'https://user:',
  'URLs without a password': 'x://a:b/',
  'many separators after a user': '://a:b@',
  'a password without an end': '://a:@b@b',
  'letters': 'a',
  'quotes': '"\'`',
  'open quotes': '"a=b ',
  'key headers': '-----BEGIN PRIVATE KEY-----\n',
  'key headers of other kinds': '-----BEGIN A',
  'web token beginnings': `.ey${'a'.repeat(20)}`,
  'XML elements': '<a b="',
  'flags': '--a ',
  'spaces': ' ',
  'tokens on one line': `"${HEX}${HEX}" `,
  'assignments on one line': `k="${HEX}Gh7/${HEX}",`,
  'credentials on one line': `password="${HEX}Gh7/x",`,
  'placeholders': 'xxxx%(a',
  'Slack beginnings': 'xoxa-1-',
}

describe('time stays proportional to the size of the input', () => {
  for (const [name, piece] of Object.entries(PIECES)) {
    it(name, () => {
      const text = piece.repeat(Math.ceil(SIZE / piece.length))
      const timed = (run: () => unknown): number => {
        const started = performance.now()
        run()
        return Math.round(performance.now() - started)
      }
      const candidates = extractCandidates(text)
      const ms = {
        rules: timed(() => scanRules(text, { filePath: 'a.ts' })),
        candidates: timed(() => extractCandidates(text)),
        features: timed(() => featurize(text, 'a.ts', candidates)),
        stage1: timed(() => scan(text, { filePath: 'a.ts' })),
      }
      if (process.env.AEGIS_TIMINGS) console.log(name, JSON.stringify(ms))
      for (const [step, t] of Object.entries(ms)) expect(t, step).toBeLessThan(LIMIT_MS)
    }, 60_000)
  }
})

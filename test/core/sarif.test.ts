import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import Ajv from 'ajv-draft-04'
import addFormats from 'ajv-formats'
import { SECRET_RULES } from '../../src/core/secrets/rules'
import { GENERIC_RULE_ID, toSarif, type SarifResultInput } from '../../src/core/sarif'

const schema = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'sarif', 'sarif-schema-2.1.0.json'), 'utf8')
) as object
const ajv = new Ajv({ allErrors: true, strict: false })
addFormats(ajv)
const validate = ajv.compile(schema)

const RAW = ['AKIA', 'Q'.repeat(16)].join('')

function result(over: Partial<SarifResultInput> = {}): SarifResultInput {
  return {
    file: 'src/config dir/app.ts',
    startLine: 3,
    startColumn: 11,
    endLine: 3,
    endColumn: 31,
    ruleId: 'aws-access-token',
    vendor: 'AWS',
    severity: 'high',
    maskedPreview: 'AK••••QQ',
    fingerprint: 'f'.repeat(64),
    ...over,
  }
}

describe('toSarif', () => {
  const log = toSarif(
    [
      result(),
      result({ ruleId: null, vendor: 'Credential of an unknown vendor', severity: 'medium', source: 'model', probability: 0.97 }),
      result({ severity: 'low', file: 'docs/readme.md', commit: 'a'.repeat(40) }),
    ],
    { toolVersion: '1.2.3' }
  )

  it('validates against the official SARIF 2.1.0 schema', () => {
    const ok = validate(log)
    expect(validate.errors ?? []).toEqual([])
    expect(ok).toBe(true)
  })

  it('declares every vendor rule plus the generic rule, each with a security severity', () => {
    const rules = log.runs[0].tool.driver.rules
    expect(rules.map((r) => r.id)).toEqual([...SECRET_RULES.map((r) => r.id), GENERIC_RULE_ID])
    for (const r of rules) {
      expect(Number(r.properties['security-severity'])).toBeGreaterThan(0)
      expect(r.properties.tags).toContain('security')
    }
  })

  it('maps severity to level and points each result at its rule by index', () => {
    const [a, b, c] = log.runs[0].results
    expect([a.level, b.level, c.level]).toEqual(['error', 'warning', 'note'])
    const rules = log.runs[0].tool.driver.rules
    expect(rules[a.ruleIndex].id).toBe('aws-access-token')
    expect(rules[b.ruleIndex].id).toBe(GENERIC_RULE_ID)
    expect(b.properties).toMatchObject({ source: 'model', probability: 0.97 })
    expect(c.properties).toMatchObject({ commit: 'a'.repeat(40) })
  })

  it('carries the ADR-0009 fingerprint so code scanning de-duplicates across runs', () => {
    expect(log.runs[0].results[0].partialFingerprints).toEqual({ 'aegisSecretHash/v1': 'f'.repeat(64) })
  })

  it('uses repository-relative, percent-encoded URIs and UTF-16 columns', () => {
    const loc = log.runs[0].results[0].locations[0].physicalLocation
    expect(loc.artifactLocation.uri).toBe('src/config%20dir/app.ts')
    expect(loc.region).toEqual({ startLine: 3, startColumn: 11, endLine: 3, endColumn: 31 })
    expect(log.runs[0].columnKind).toBe('utf16CodeUnits')
  })

  it('never contains a raw secret, only the masked preview', () => {
    const json = JSON.stringify(toSarif([result()], { toolVersion: '1' }))
    expect(json).not.toContain(RAW)
    expect(json).toContain('AK••••QQ')
  })

  it('is valid with no results', () => {
    expect(validate(toSarif([], { toolVersion: '0.0.0' }))).toBe(true)
  })
})

/**
 * SARIF 2.1.0 writer for the CLI and the GitHub Action.
 *
 * Results carry `partialFingerprints["aegisSecretHash/v1"]` (the ADR-0009 HMAC),
 * which identifies a credential across runs; GitHub itself goes by the line hash
 * its upload action adds. Only masked previews are written — never the raw value.
 * Validated against the official OASIS schema in test/core/sarif.test.ts.
 */
import { FINGERPRINT_RULE_GENERIC } from './baseline'
import type { FindingSource } from './secrets/pipeline'
import { SECRET_RULES, type Severity } from './secrets/rules'

export const SARIF_SCHEMA = 'https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json'
export const GENERIC_RULE_ID = FINGERPRINT_RULE_GENERIC
export const FINGERPRINT_KEY = 'aegisSecretHash/v1'
const INFORMATION_URI = 'https://github.com/anonymousz77/aegis'

type Level = 'error' | 'warning' | 'note'
const LEVEL: Record<Severity, Level> = { high: 'error', medium: 'warning', low: 'note' }
/** GitHub code scanning buckets: ≥7 high, 4–6.9 medium, <4 low. */
const SECURITY_SEVERITY: Record<Severity, string> = { high: '8.0', medium: '5.5', low: '2.0' }

export interface SarifResultInput {
  /** Repository-relative path with forward slashes. */
  file: string
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
  ruleId: string | null
  vendor: string
  severity: Severity
  maskedPreview: string
  /** HMAC fingerprint (ADR-0009); missing where a short password could be guessed from it. */
  fingerprint?: string
  source?: FindingSource
  probability?: number
  /** Commit that introduced the line (history scans). */
  commit?: string
}

export interface SarifRule {
  id: string
  name: string
  shortDescription: { text: string }
  fullDescription: { text: string }
  help: { text: string }
  defaultConfiguration: { level: Level }
  properties: { tags: string[]; precision: string; 'security-severity': string }
}

export interface SarifResult {
  ruleId: string
  ruleIndex: number
  level: Level
  message: { text: string }
  locations: {
    physicalLocation: {
      artifactLocation: { uri: string }
      region: { startLine: number; startColumn: number; endLine: number; endColumn: number }
    }
  }[]
  partialFingerprints?: Record<string, string>
  properties: Record<string, unknown>
}

export interface SarifLog {
  $schema: string
  version: '2.1.0'
  runs: {
    tool: { driver: { name: string; semanticVersion: string; informationUri: string; rules: SarifRule[] } }
    columnKind: 'utf16CodeUnits'
    invocations: { executionSuccessful: true; toolExecutionNotifications: { level: Level; message: { text: string } }[] }[]
    results: SarifResult[]
  }[]
}

const HELP =
  'Remove the value from the source, rotate the credential with its issuer, and load it from the environment or a ' +
  'secret manager. To accept an existing finding, add it to the baseline (`aegis baseline update`); to mark an ' +
  'intentional test value, add an `aegis-allow` comment on its line.'

function rules(): SarifRule[] {
  const out: SarifRule[] = SECRET_RULES.map((r) => ({
    id: r.id,
    name: pascal(r.id),
    shortDescription: { text: `${r.vendor} credential` },
    fullDescription: { text: `Matches the ${r.vendor} credential format (pattern source: ${r.source}).` },
    help: { text: HELP },
    defaultConfiguration: { level: LEVEL[r.baseSeverity] },
    properties: { tags: ['security', 'secret'], precision: 'high', 'security-severity': SECURITY_SEVERITY[r.baseSeverity] },
  }))
  out.push({
    id: GENERIC_RULE_ID,
    name: 'GenericSecret',
    shortDescription: { text: 'Likely hard-coded secret' },
    fullDescription: {
      text: 'A high-entropy value in a credential-like context with no matching vendor rule, flagged by the stage-2 classifier or the entropy gate.',
    },
    help: { text: HELP },
    defaultConfiguration: { level: 'warning' },
    properties: { tags: ['security', 'secret'], precision: 'medium', 'security-severity': SECURITY_SEVERITY.medium },
  })
  return out
}

/** `notes` say what the scan did not look at. */
export function toSarif(results: readonly SarifResultInput[], opts: { toolVersion: string; notes?: readonly string[] }): SarifLog {
  const ruleList = rules()
  const index = new Map(ruleList.map((r, i) => [r.id, i]))
  /** The rule of a finding. GitHub takes the severity of an alert from the rule, so one that differs gets its own. */
  const ruleFor = (id: string, severity: Severity): string => {
    const base = ruleList[index.get(id) as number]
    if (base.properties['security-severity'] === SECURITY_SEVERITY[severity]) return id
    const variant = `${id}/${severity}`
    if (!index.has(variant)) {
      index.set(variant, ruleList.length)
      ruleList.push({
        ...base,
        id: variant,
        name: base.name + pascal(severity),
        shortDescription: { text: `${base.shortDescription.text} (${severity})` },
        defaultConfiguration: { level: LEVEL[severity] },
        properties: { ...base.properties, 'security-severity': SECURITY_SEVERITY[severity] },
      })
    }
    return variant
  }
  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: { name: 'Aegis', semanticVersion: opts.toolVersion, informationUri: INFORMATION_URI, rules: ruleList },
        },
        columnKind: 'utf16CodeUnits',
        invocations: [
          { executionSuccessful: true, toolExecutionNotifications: (opts.notes ?? []).map((text) => ({ level: 'note', message: { text } })) },
        ],
        results: results.map((r) => {
          const ruleId = ruleFor(r.ruleId !== null && index.has(r.ruleId) ? r.ruleId : GENERIC_RULE_ID, r.severity)
          const properties: Record<string, unknown> = { severity: r.severity }
          if (r.source) properties.source = r.source
          if (r.probability !== undefined) properties.probability = r.probability
          if (r.commit) properties.commit = r.commit
          return {
            ruleId,
            ruleIndex: index.get(ruleId) as number,
            level: LEVEL[r.severity],
            message: { text: `${r.vendor} (${r.severity}): ${r.maskedPreview}` },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: encodePath(r.file) },
                  region: { startLine: r.startLine, startColumn: r.startColumn, endLine: r.endLine, endColumn: r.endColumn },
                },
              },
            ],
            ...(r.fingerprint === undefined ? {} : { partialFingerprints: { [FINGERPRINT_KEY]: r.fingerprint } }),
            properties,
          }
        }),
      },
    ],
  }
}

/** Relative URI reference: each path segment percent-encoded (RFC 3986). */
function encodePath(file: string): string {
  return file.split('/').map(encodeURIComponent).join('/')
}

function pascal(id: string): string {
  return id
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join('')
}

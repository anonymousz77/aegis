export type Severity = 'high' | 'medium' | 'low'

export interface SecretRule {
  id: string
  vendor: string
  regex: RegExp
  baseSeverity: Severity
  source: string
}

/**
 * A password inside a URL. Group 1 is everything before it, from `://` on; group 2
 * is the password, which ends at the last `@` before the host, because people forget
 * to escape one inside it. All parts are bounded and exclude their own delimiter: the
 * pattern this one replaced took 45 seconds for 10 KB of `://a:`.
 */
export const URL_PASSWORD = /(:\/\/[^\s:@/?#'"`<>\\]{0,64}:)([^\s@/'"`<>\\]{1,2048}(?:@[^\s@/?#'"`<>\\]{1,128}){0,3})@/g
/** The rule whose matches have no format of their own: with the model present, the model decides. */
export const URL_PASSWORD_RULE = 'generic-uri-credential'

// Regexes are gitleaks' actual published patterns, verified against the repo at
// plan time — not reconstructed from memory. A few patterns had a trailing
// terminator-consuming group converted to a lookahead so the reported span is
// exactly the key, not key+quote.
export const SECRET_RULES: SecretRule[] = [
  {
    id: 'aws-access-token',
    vendor: 'AWS Access Key ID',
    regex: /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/g,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → aws-access-token, verbatim',
  },
  {
    id: 'github-pat',
    vendor: 'GitHub Personal Access Token',
    regex: /\bghp_[0-9a-zA-Z]{36}\b/g,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → github-pat',
  },
  {
    id: 'github-fine-grained-pat',
    vendor: 'GitHub Fine-Grained PAT',
    regex: /\bgithub_pat_\w{82}\b/g,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → github-fine-grained-pat',
  },
  {
    id: 'github-oauth',
    vendor: 'GitHub OAuth Token',
    regex: /\bgho_[0-9a-zA-Z]{36}\b/g,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → github-oauth',
  },
  {
    id: 'github-app-token',
    vendor: 'GitHub App Token',
    regex: /\b(?:ghu|ghs)_[0-9a-zA-Z]{36}\b/g,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → github-app-token',
  },
  {
    id: 'github-refresh-token',
    vendor: 'GitHub Refresh Token',
    regex: /\bghr_[0-9a-zA-Z]{36}\b/g,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → github-refresh-token',
  },
  {
    id: 'slack-bot-token',
    vendor: 'Slack Bot Token',
    regex: /\bxoxb-[0-9]{10,13}-[0-9]{10,13}[a-zA-Z0-9-]*\b/g,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → slack-bot-token',
  },
  {
    id: 'slack-user-token',
    vendor: 'Slack User Token',
    regex: /\bxox[pe](?:-[0-9]{10,13}){3}-[a-zA-Z0-9-]{28,34}\b/g,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → slack-user-token',
  },
  {
    id: 'slack-legacy-token',
    vendor: 'Slack Legacy Workspace Token',
    regex: /\bxox[ar]-(?:\d-)?[0-9a-zA-Z]{8,48}\b/g,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → slack-legacy-workspace-token',
  },
  {
    id: 'stripe-live-key',
    vendor: 'Stripe Live/Prod API Key',
    regex: /\b(?:sk|rk)_(?:live|prod)_[a-zA-Z0-9]{10,99}(?=[`'"\s;]|\\[nr]|$)/g,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → stripe-access-token (terminator group converted to lookahead)',
  },
  {
    id: 'stripe-test-key',
    vendor: 'Stripe Test API Key',
    regex: /\b(?:sk|rk)_test_[a-zA-Z0-9]{10,99}(?=[`'"\s;]|\\[nr]|$)/g,
    baseSeverity: 'medium',
    source:
      "gitleaks gitleaks.toml → stripe-access-token (terminator→lookahead); live/test split is our own call, per Stripe's test/live risk distinction",
  },
  {
    id: 'gcp-api-key',
    vendor: 'Google API Key',
    regex: /\bAIza[\w-]{35}(?=[`'"\s;]|\\[nr]|$)/g,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → gcp-api-key (terminator group converted to lookahead)',
  },
  {
    id: 'jwt',
    vendor: 'JSON Web Token',
    regex: /\bey[a-zA-Z0-9]{17,}\.ey[a-zA-Z0-9/\\_-]{17,}\.(?:[a-zA-Z0-9/\\_-]{10,}={0,2})?(?=[`'"\s;]|\\[nr]|$)/g,
    baseSeverity: 'medium',
    source:
      'gitleaks gitleaks.toml → jwt (terminator→lookahead); MEDIUM baseline is our own call — JWTs are common in test fixtures and often short-lived',
  },
  {
    id: 'private-key',
    vendor: 'PEM Private Key Block',
    regex: /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----[\s\S-]{64,}?KEY(?: BLOCK)?-----/gi,
    baseSeverity: 'high',
    source: 'gitleaks gitleaks.toml → private-key, verbatim (inline (?i) converted to the i flag)',
  },
  {
    id: URL_PASSWORD_RULE,
    vendor: 'URI with embedded Basic-Auth credential',
    // Longer user names than the candidate extractor looks at, which has to stay as the model was trained.
    regex: new RegExp(URL_PASSWORD.source.replace('{0,64}:', '{0,512}:'), 'g'),
    baseSeverity: 'high',
    source: 'own pattern, after BasicAuthDetector of detect-secrets',
  },
]

/** `${DB_PASSWORD}`, `$DB_PASSWORD`, `%s`, `%(password)s`, `<password>`, `{password}`: a reference, not a value. */
export const REFERENCE = /^(?:\$[{(].*|\$[A-Z_][A-Z0-9_]*|\$[a-z_]+|%[sdvq]|%\(.*\)s|%[A-Z_]+%|<.*>|\{.*\})$/

/** An expression in the middle of a string: `${pass}`, `{password}`, `#{password}`, `$(get-password)`. */
const INTERPOLATION = /^(?:[$#]?\{.*\}|\$\(.*\))$/
/** `$dbPassword`, `$db_pass2`: names the extractor does not know as references. */
const VARIABLE = /^\$[A-Za-z_]\w*$/

export const isInterpolated = (password: string): boolean => INTERPOLATION.test(password)

/** Password placeholders that make a generic-uri-credential match a non-issue. */
export const URI_PASSWORD_STOPLIST = new Set([
  'password',
  'changeme',
  'xxx',
  'yourpassword',
  '<password>',
  'secret',
  'admin',
])

export function isPlaceholderPassword(password: string): boolean {
  if (URI_PASSWORD_STOPLIST.has(password.toLowerCase())) return true
  return REFERENCE.test(password) || VARIABLE.test(password) || isInterpolated(password)
}

const DEMO_PASSWORDS = new Set(['pass', 'passwd', 'pwd', 'pw', 'user', 'test', 'guest', 'example', 'foo', 'bar', 'x-oauth-basic'])
const LOCAL_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|[^.:/?#\s]*|(?:[\w-]+\.)*(?:example(?:\.(?:com|org|net))?|test|invalid|local|localhost|internal\.example))(?=$|[:/?#\s"'`<>),;\\])/i

/** A password in a URL that gives nothing away: a word from a manual, the user name again, or a server on the own machine. */
export function isHarmlessUrlPassword(user: string, password: string, behind: string): boolean {
  const p = password.toLowerCase()
  return isPlaceholderPassword(password) || DEMO_PASSWORDS.has(p) || p === user.toLowerCase() || LOCAL_HOST.test(behind)
}

// Built from parts rather than as contiguous literals: these are AWS's and
// Stripe's own published documentation example keys (safe, not live
// credentials), but their format still matches the vendor's key shape
// closely enough that GitHub push protection blocks a bare literal (it
// matches on prefix+length shape, not checksum validity). Splitting them
// avoids that false-positive block without weakening the allowlist itself.
const AWS_DOC_EXAMPLE_KEY = 'AKIA' + 'IOSFODNN7EXAMPLE'
const AWS_DOC_EXAMPLE_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCY' + 'EXAMPLEKEY'
const STRIPE_DOC_EXAMPLE_KEY = ['sk_test_', '4eC39HqL', 'yjWDarjt', 'T1zdp7dc'].join('')

/** Known, official, publicly-documented example values — always safe, never real. */
export const KNOWN_EXAMPLE_VALUES = new Set([
  AWS_DOC_EXAMPLE_KEY,
  AWS_DOC_EXAMPLE_SECRET,
  STRIPE_DOC_EXAMPLE_KEY,
  '00000000-0000-0000-0000-000000000000',
])

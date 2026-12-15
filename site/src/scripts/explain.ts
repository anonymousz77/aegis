/**
 * What a card says when it is picked up: what the string is, what it can do or why it is harmless,
 * and what to do about it. Three short sentences at most. Every kind of key the rules know has its own
 * words (a test checks it); the rest is described by its shape and by what the scanner saw.
 */
import type { Looks } from '../engine/sort'

export type Severity = 'high' | 'medium' | 'low'
export type Source = 'rule' | 'model' | 'entropy'

/** What is known about a string: from the sort in the page, or from a saved report (no shape, no marks). */
export interface About {
  /** The vendor name the scanner gives it, as in a report. */
  kind: string | null
  severity: Severity | null
  source: Source | null
  falls: boolean
  probability: number | null
  looks?: Looks
  marks?: boolean[] | null
  name?: string | null
}

export interface Explained {
  tone: 'credential' | 'harmless' | 'example'
  /** The verdict and severity, in words: colour is never the only sign. */
  chip: string
  title: string
  what: string
  why: string
  todo: string | null
  /** A few words for the edge of the card. */
  spine: string
}

interface Kind {
  title: string
  spine: string
  what: string
  todo: string
}

export const UNKNOWN_VENDOR = 'Credential of an unknown vendor'

const ENV = 'load it from the environment or a secret store'

/** Every vendor name the rules give a finding (src/core/secrets/rules.ts). */
export const KINDS: Record<string, Kind> = {
  'AWS Access Key ID': {
    title: 'AWS access key ID',
    spine: 'AWS key',
    what: 'The first half of an AWS access key. With the secret key that usually sits next to it, a program can use the AWS account with every right of the key’s user.',
    todo: `Deactivate the key in AWS IAM, make a new one, and ${ENV}.`,
  },
  'GitHub Personal Access Token': {
    title: 'GitHub personal access token',
    spine: 'GitHub token',
    what: 'Acts as the person who made it, on every repository they can reach, within the scopes chosen for it.',
    todo: 'Delete it under GitHub Settings → Developer settings, and make a new one with only the scopes needed.',
  },
  'GitHub Fine-Grained PAT': {
    title: 'GitHub fine-grained token',
    spine: 'GitHub token',
    what: 'Acts as the person who made it, on the repositories and with the permissions chosen for it.',
    todo: 'Delete it under GitHub Settings → Developer settings, and make a new one.',
  },
  'GitHub OAuth Token': {
    title: 'GitHub OAuth token',
    spine: 'GitHub token',
    what: 'Given to an app a person signed in to: it acts as that person, within the app’s scopes.',
    todo: 'Revoke the app’s access under GitHub Settings → Applications.',
  },
  'GitHub App Token': {
    title: 'GitHub App token',
    spine: 'GitHub token',
    what: 'Lets a GitHub App act on the repositories it is installed on. It expires within hours, but until then it has the app’s permissions.',
    todo: 'Revoke it, and find out how a live token reached the code.',
  },
  'GitHub Refresh Token': {
    title: 'GitHub refresh token',
    spine: 'GitHub token',
    what: 'Lets an app get new GitHub tokens for a person, again and again, for as long as it is valid.',
    todo: 'Revoke the app’s access under GitHub Settings → Applications.',
  },
  'Slack Bot Token': {
    title: 'Slack bot token',
    spine: 'Slack token',
    what: 'Lets a program read and post in a Slack workspace as the app’s bot, with the bot’s permissions.',
    todo: 'Revoke it in the app’s Slack settings and issue a new one.',
  },
  'Slack User Token': {
    title: 'Slack user token',
    spine: 'Slack token',
    what: 'Acts as a person in a Slack workspace: it reads what they can read and posts as them, within its scopes.',
    todo: 'Revoke it in the app’s Slack settings and issue a new one.',
  },
  'Slack Legacy Workspace Token': {
    title: 'Slack legacy token',
    spine: 'Slack token',
    what: 'An older kind of Slack token, often with wide access to a whole workspace.',
    todo: 'Revoke it in Slack, and use the token of a Slack app instead.',
  },
  'Stripe Live/Prod API Key': {
    title: 'Stripe live key',
    spine: 'Stripe key',
    what: 'Works on a live Stripe account: a secret key can charge cards, refund and read customer data; a restricted key what it was allowed.',
    todo: 'Roll the key in the Stripe Dashboard, under Developers → API keys.',
  },
  'Stripe Test API Key': {
    title: 'Stripe test key',
    spine: 'Stripe test key',
    what: 'Works only in Stripe’s test mode: no real money moves, but the test account’s data and settings are open to it.',
    todo: 'Roll it in the Stripe Dashboard if the test account matters.',
  },
  'Google API Key': {
    title: 'Google API key',
    spine: 'Google key',
    what: 'Calls the Google APIs enabled for its project, billed to that project. A key limited to one website, as for a map in a page, is meant to be seen.',
    todo: 'Restrict or delete it in Google Cloud Console → Credentials.',
  },
  'JSON Web Token': {
    title: 'JSON Web Token',
    spine: 'JWT',
    what: 'A signed pass that a service accepts as proof of who someone is, until it expires.',
    todo: 'If it has not expired, end the session it belongs to; then take it out of the code.',
  },
  'PEM Private Key Block': {
    title: 'Private key',
    spine: 'Private key',
    what: 'The private half of a key pair: whoever has it can sign, decrypt or log in as its owner, be it a server, a certificate or an SSH user.',
    todo: 'Replace the key pair, and revoke anything issued for it, such as a certificate.',
  },
  'URI with embedded Basic-Auth credential': {
    title: 'Password in an address',
    spine: 'URL password',
    what: 'A user name and password written into an address, of a database or a proxy for instance: whoever reads it can log in.',
    todo: 'Change the password, and pass the address in from the environment.',
  },
  [UNKNOWN_VENDOR]: {
    title: 'A secret of an unknown service',
    spine: 'Credential',
    what: 'It matches no provider’s format, but the model judged it a password, token or key, by its shape and the code around it.',
    todo: `Find the service it belongs to, change it there, and ${ENV}.`,
  },
}

const RANDOM: Kind = {
  title: 'A random-looking string',
  spine: 'Random string',
  what: 'A long random string where secrets are often kept. Without the model, randomness alone raised it.',
  todo: `If it is a secret, change it and ${ENV}; if not, record it with aegis baseline update.`,
}

/** A finding of a report saved before the dashboard kept what each one was: only its severity is known. */
const UNKEPT: Kind = {
  title: 'A finding',
  spine: 'Finding',
  what: 'This report was saved before the dashboard kept what each finding is, so only its severity is known here.',
  todo: 'Open the report file to see what it is and where.',
}

/** The shapes of harmless strings, by what they usually are. */
const SHAPES: Record<Looks, { title: string; what: string }> = {
  commit: { title: 'Looks like a commit hash', what: '40 hexadecimal characters: the shape of a git commit or a SHA-1 hash. It names a version; it opens nothing.' },
  sha256: { title: 'Looks like a SHA-256 hash', what: '64 hexadecimal characters: a fingerprint of some content. It opens nothing.' },
  md5: { title: 'Looks like an MD5 hash', what: '32 hexadecimal characters: a fingerprint of some content, or an ID.' },
  uuid: { title: 'A UUID', what: 'An identifier of a record or an object. It names something; it opens nothing.' },
  integrity: { title: 'A package checksum', what: 'An integrity hash from a lock file: the package manager uses it to check a download.' },
  hex: { title: 'A hexadecimal value', what: 'Hexadecimal digits, as used for hashes, IDs and colours.' },
  jwt: { title: 'Looks like a JSON Web Token', what: 'Three dotted parts, as a signed token has.' },
  url: { title: 'An address', what: 'A web or database address.' },
  pem: { title: 'A PEM block', what: 'A key or certificate in text form.' },
  base64: { title: 'An encoded value', what: 'Letters, digits and a few signs, as base64 or an ID is written.' },
  text: { title: 'A plain string', what: 'Picked out for its length and its mix of characters, as every string that could be a key is.' },
}

/** Why a harmless string stays, from what was punched on its card: the two strongest reasons. */
function reasons(about: About): string[] {
  const m = about.marks
  if (!m) return []
  const out: string[] = []
  if (m[4]) out.push('it is marked as an example or a test')
  if (m[3]) out.push('it is shaped like a hash or an ID')
  if (m[5]) out.push('it sits in a comment')
  if (!m[1]) out.push('nothing around it names a credential')
  if (!m[2]) out.push('it is not random enough')
  return out.slice(0, 2)
}

const sure = (p: number | null): string => (p === null ? '' : p > 0.995 ? 'over 99%' : p < 0.005 ? 'under 1%' : `${Math.round(p * 100)}%`)
const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

export function kindOf(about: Pick<About, 'kind' | 'source'>): Kind {
  if (about.kind === null && about.source === null) return UNKEPT
  if (about.kind && KINDS[about.kind]) return KINDS[about.kind]
  if (about.kind?.startsWith('Random-looking') || about.source === 'entropy') return RANDOM
  return KINDS[UNKNOWN_VENDOR]
}

export function explain(about: About): Explained {
  const named = about.name ? ` Its name in the code: ${about.name}.` : ''
  // A finding listed below every warning: in a test or an example, a placeholder, or weak evidence.
  if (about.severity === 'low') {
    const k = kindOf(about)
    return {
      tone: 'example',
      chip: 'Low severity · listed, no warning',
      title: k.title,
      what: k.what,
      why: `Aegis lists it with low severity and does not warn: it stands where examples and tests usually are, it looks like a placeholder, or the evidence for it is weak.${named}`,
      todo: 'Nothing, if it is only an example. If it is real, treat it as a credential.',
      spine: `${k.spine} · low`,
    }
  }
  if (about.falls) {
    const k = kindOf(about)
    const how =
      about.source === null
        ? ''
        : about.source === 'rule'
        ? 'Its format is known to the rules.'
        : about.source === 'model' && about.probability !== null
          ? `The model is ${sure(about.probability)} sure.`
          : about.source === 'model'
            ? 'The model judged it a credential.'
            : 'It looks random, where secrets are kept.'
    return {
      tone: 'credential',
      chip: `Credential · ${about.severity ?? 'medium'} severity`,
      title: k.title,
      what: k.what,
      why: `It is written in plain text: anyone who can read the file, its history or a copy of it can use it.${how ? ` ${how}` : ''}${named}`,
      todo: k.todo,
      spine: k.spine,
    }
  }
  const shape = SHAPES[about.looks ?? 'text']
  const why = reasons(about)
  const odds = about.probability === null ? '' : ` The model puts the chance that it is a credential at ${sure(about.probability)}.`
  return {
    tone: 'harmless',
    chip: 'Harmless',
    title: shape.title,
    what: shape.what,
    why: `${why.length ? `It stays because ${why.join(' and ')}.` : 'The model judged it harmless.'}${odds}${named}`,
    todo: null,
    spine: 'Harmless',
  }
}

/** For screen readers, one line per card: what it is and the verdict. */
export function summary(about: About): string {
  const e = explain(about)
  return `${e.title}. ${sentence(e.chip.replace(' · ', ', '))}.`
}

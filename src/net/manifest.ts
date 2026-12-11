/**
 * The network manifest is the complete list of things Aegis may ever download.
 * Every URL is pinned to an immutable revision and every file to a SHA-256, so
 * integrity does not depend on the transport or the CDN (ADR-0008).
 */

export interface ManifestFile {
  /** Relative path inside the model directory, using forward slashes. */
  path: string
  /** Exact HTTPS URL, pinned to a commit SHA. */
  url: string
  size: number
  sha256: string
}

export interface ModelManifest {
  id: string
  description: string
  license: string
  source: string
  files: ManifestFile[]
}

export interface NetManifest {
  version: 1
  /** Redirect targets are allowed only on these host suffixes (each starts with a dot). */
  allowedRedirectHostSuffixes: string[]
  models: ModelManifest[]
}

function fail(msg: string): never {
  throw new Error(`invalid network manifest: ${msg}`)
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.length === 0) fail(`${field} must be a non-empty string`)
  return v
}

function parseFile(v: unknown, where: string): ManifestFile {
  if (!isRecord(v)) fail(`${where} must be an object`)
  const filePath = str(v.path, `${where}.path`)
  if (filePath.startsWith('/') || filePath.includes('\\') || /^[A-Za-z]:/.test(filePath) || filePath.split('/').includes('..')) {
    fail(`${where}.path must be a relative forward-slash path inside the model directory`)
  }
  const url = str(v.url, `${where}.url`)
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    fail(`${where}.url is not a URL`)
  }
  if (parsed.protocol !== 'https:') fail(`${where}.url must use https`)
  const size = v.size
  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) fail(`${where}.size must be a positive integer`)
  const sha256 = str(v.sha256, `${where}.sha256`)
  if (!/^[0-9a-f]{64}$/.test(sha256)) fail(`${where}.sha256 must be 64 lowercase hex characters`)
  return { path: filePath, url, size, sha256 }
}

export function parseManifest(raw: unknown): NetManifest {
  if (!isRecord(raw)) fail('root must be an object')
  if (raw.version !== 1) fail(`unsupported version ${String(raw.version)}`)
  const suffixes = raw.allowedRedirectHostSuffixes
  if (!Array.isArray(suffixes) || !suffixes.every((s) => typeof s === 'string' && s.startsWith('.'))) {
    fail('allowedRedirectHostSuffixes must be an array of strings starting with "."')
  }
  if (!Array.isArray(raw.models)) fail('models must be an array')
  const models = raw.models.map((m, i): ModelManifest => {
    if (!isRecord(m)) fail(`models[${i}] must be an object`)
    if (!Array.isArray(m.files) || m.files.length === 0) fail(`models[${i}].files must be a non-empty array`)
    return {
      id: str(m.id, `models[${i}].id`),
      description: typeof m.description === 'string' ? m.description : '',
      license: str(m.license, `models[${i}].license`),
      source: typeof m.source === 'string' ? m.source : '',
      files: m.files.map((f, j) => parseFile(f, `models[${i}].files[${j}]`)),
    }
  })
  return { version: 1, allowedRedirectHostSuffixes: suffixes as string[], models }
}

export function manifestUrls(m: NetManifest): string[] {
  return m.models.flatMap((model) => model.files.map((f) => f.url))
}

export function findModel(m: NetManifest, id: string): ModelManifest {
  const model = m.models.find((x) => x.id === id)
  if (!model) throw new Error(`unknown model "${id}" (not in the network manifest)`)
  return model
}

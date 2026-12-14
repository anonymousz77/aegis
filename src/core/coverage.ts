/**
 * What a scan looked at less closely, or not at all. Every report says so: a
 * clean result must never hide a file nobody read.
 */

/** Larger texts are checked with the vendor rules only. */
export const FULL_SCAN_BYTES = 1024 * 1024
/** Larger files are not read. The vendor rules alone need a few ms per MB. */
export const MAX_SCAN_BYTES = 16 * 1024 * 1024

export interface Coverage {
  /** Files without text; there is nothing to find in them. */
  binary: number
  /** Files over `MAX_SCAN_BYTES`. */
  tooLarge: number
  /** Files and folders passed over on purpose: ignored by git, links, other repositories, dependency folders. A folder counts once. */
  leftOut: number
  /** Files the system refused to hand over. */
  unreadable: number
  /** Files over the limit for a full scan. */
  rulesOnly: number
  /** Values beyond the limit per file that the model did not score. */
  notScored: number
  /** Files the model should have looked at, but could not. */
  withoutModel: number
}

export const fullCoverage = (): Coverage => ({ binary: 0, tooLarge: 0, leftOut: 0, unreadable: 0, rulesOnly: 0, notScored: 0, withoutModel: 0 })

export function formatBytes(n: number): string {
  for (const [unit, size] of [['MB', 1024 * 1024], ['KB', 1024]] as const) if (n >= size && n % size === 0) return `${n / size} ${unit}`
  return `${n} bytes`
}

const files = (n: number): string => (n === 1 ? '1 file' : `${n} files`)

/** One phrase for each thing that is not zero. */
export function describeCoverage(c: Coverage, limits: { full: number; max: number }): string[] {
  const out: string[] = []
  if (c.binary > 0) out.push(`${c.binary} binary ${c.binary === 1 ? 'file' : 'files'} skipped`)
  if (c.tooLarge > 0) out.push(`${files(c.tooLarge)} over ${formatBytes(limits.max)} NOT scanned`)
  if (c.leftOut > 0) out.push(`${c.leftOut} ignored or linked ${c.leftOut === 1 ? 'path' : 'paths'} left out`)
  if (c.unreadable > 0) out.push(`${files(c.unreadable)} could NOT be read`)
  if (c.rulesOnly > 0) out.push(`${files(c.rulesOnly)} over ${formatBytes(limits.full)} checked with the vendor rules only`)
  if (c.notScored > 0) out.push(`${c.notScored} ${c.notScored === 1 ? 'value' : 'values'} over the limit per file not scored`)
  if (c.withoutModel > 0) out.push(`${files(c.withoutModel)} checked with the vendor rules only, because the model does NOT work`)
  return out
}

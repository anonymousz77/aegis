/** Reads the lines each search result shows, from the files as they are now. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { previewOf, type Preview } from '../core/search/preview'
import { decodeText, within } from '../runtime/fsutil'
import { MAX_INDEXED_FILE } from './indexer'
import type { SearchHit } from './searchIndex'

function readLines(root: string, rel: string): string[] | null {
  const full = path.join(root, rel)
  try {
    const st = fs.lstatSync(full)
    if (!st.isFile() || st.size > MAX_INDEXED_FILE || !within(fs.realpathSync(full), fs.realpathSync(root))) return null
    return decodeText(fs.readFileSync(full), MAX_INDEXED_FILE)?.split('\n') ?? null
  } catch {
    return null
  }
}

/** Adds a preview to every hit; hits whose file is gone are dropped. */
export function withPreviews<H extends SearchHit>(root: string, hits: readonly H[], terms: readonly string[]): (H & { preview: Preview })[] {
  const files = new Map<string, string[] | null>()
  const out: (H & { preview: Preview })[] = []
  for (const hit of hits) {
    let lines = files.get(hit.file)
    if (lines === undefined) files.set(hit.file, (lines = readLines(root, hit.file)))
    if (lines) out.push({ ...hit, preview: previewOf(lines, hit.startLine, hit.endLine, terms) })
  }
  return out
}

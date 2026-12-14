/** Messages between the search view (a sandboxed page) and the extension. */
import type { PreviewLine } from '../../core/search/preview'

export type ViewState =
  | { kind: 'noFolder' }
  | { kind: 'disabled' }
  /** The folder is open in restricted mode. */
  | { kind: 'untrusted' }
  /** The embedding model is not on this computer yet, or its files are damaged. */
  | { kind: 'setup'; megabytes: string; host: string; damaged: boolean }
  | { kind: 'downloading' }
  | { kind: 'starting' }
  | { kind: 'indexing'; done: number; total: number }
  | { kind: 'ready'; files: number; limited: boolean }
  | { kind: 'failed'; reason: string }

export interface ViewHit {
  /** Function or class name, when the result is one. */
  symbol: string | null
  file: string
  /** Set when several folders are open. */
  folder: string | null
  startLine: number
  endLine: number
  previewLine: number
  preview: PreviewLine[]
}

export type ToView =
  | { type: 'state'; state: ViewState }
  | { type: 'results'; id: number; hits: ViewHit[] }
  | { type: 'searchFailed'; id: number; message: string }
  /** Focuses the input; `query` replaces its text. */
  | { type: 'focus'; query?: string }

export type ViewAction = 'download' | 'installFromFolder' | 'retry' | 'cancel' | 'openFolder' | 'enable' | 'trust'

export type FromView =
  | { type: 'ready' }
  | { type: 'search'; id: number; query: string }
  /** `index` points into the results of search `id`; the page never names a file itself. */
  | { type: 'open'; id: number; index: number; beside: boolean; keepFocus: boolean }
  | { type: 'action'; action: ViewAction }

const ACTIONS: readonly string[] = ['download', 'installFromFolder', 'retry', 'cancel', 'openFolder', 'enable', 'trust'] satisfies ViewAction[]
export const MAX_QUERY_CHARS = 500

const isIndex = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0

/** Checks a message from the page; anything unexpected is dropped. */
export function parseFromView(m: unknown): FromView | null {
  if (typeof m !== 'object' || m === null) return null
  const o = m as Record<string, unknown>
  switch (o.type) {
    case 'ready':
      return { type: 'ready' }
    case 'search':
      return isIndex(o.id) && typeof o.query === 'string' ? { type: 'search', id: o.id, query: o.query.slice(0, MAX_QUERY_CHARS) } : null
    case 'open':
      return isIndex(o.id) && isIndex(o.index)
        ? { type: 'open', id: o.id, index: o.index, beside: o.beside === true, keepFocus: o.keepFocus === true }
        : null
    case 'action':
      return typeof o.action === 'string' && ACTIONS.includes(o.action) ? { type: 'action', action: o.action as ViewAction } : null
    default:
      return null
  }
}

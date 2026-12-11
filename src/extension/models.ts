import * as vscode from 'vscode'
import * as path from 'node:path'
import {
  embeddingModel,
  ensureModel,
  modelDirectory,
  verifyModel,
  EMBEDDING_MODEL_ID,
  type EgressGuard,
  type FileStatus,
} from '../net'
import type { ConfigService } from './config'
import type { Logger } from './log'

export function modelBaseDir(context: vscode.ExtensionContext): string {
  return path.join(context.globalStorageUri.fsPath, 'models')
}

export type ModelState = 'verified' | 'missing' | 'corrupt'

export function summarize(statuses: FileStatus[]): ModelState {
  if (statuses.every((s) => s.status === 'ok')) return 'verified'
  if (statuses.some((s) => s.status === 'corrupt')) return 'corrupt'
  return 'missing'
}

function formatBytes(n: number): string {
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Downloads the embedding model after explicit consent when `aegis.offlineOnly`
 * is on (the default). Returns true when the model is present and verified.
 */
export async function downloadModels(
  guard: EgressGuard,
  baseDir: string,
  config: ConfigService,
  log: Logger
): Promise<boolean> {
  const model = embeddingModel()
  const dir = modelDirectory(baseDir, EMBEDDING_MODEL_ID)
  if (summarize(await verifyModel(model, dir)) === 'verified') return true

  const total = model.files.reduce((s, f) => s + f.size, 0)
  if (config.get().offlineOnly) {
    const host = new URL(model.files[0].url).host
    const choice = await vscode.window.showInformationMessage(
      `Aegis semantic search needs a one-time ${formatBytes(total)} model download from ${host}.`,
      {
        modal: true,
        detail:
          'The files are pinned to a fixed revision and verified against SHA-256 hashes shipped with Aegis. ' +
          'No code or other data is sent. Secret detection works without this download.',
      },
      'Download'
    )
    if (choice !== 'Download') {
      log.info('model download declined by user')
      return false
    }
  }

  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Aegis: downloading embedding model', cancellable: true },
    async (progress, token) => {
      const ac = new AbortController()
      const sub = token.onCancellationRequested(() => ac.abort())
      const done = new Map<string, number>()
      let reported = 0
      try {
        await ensureModel(guard, model, dir, {
          signal: ac.signal,
          onProgress: (p) => {
            done.set(p.file, p.received)
            const sum = [...done.values()].reduce((a, b) => a + b, 0)
            const pct = Math.floor((sum / total) * 100)
            if (pct > reported) {
              progress.report({ increment: pct - reported, message: `${formatBytes(sum)} / ${formatBytes(total)}` })
              reported = pct
            }
          },
        })
        log.info(`embedding model ${EMBEDDING_MODEL_ID} downloaded and verified`)
        return true
      } catch (err) {
        log.error('model download failed', err)
        if (!ac.signal.aborted) {
          void vscode.window.showErrorMessage(`Aegis: model download failed — ${err instanceof Error ? err.message : String(err)}`)
        }
        return false
      } finally {
        sub.dispose()
      }
    }
  )
}

/** "Aegis: Verify Offline Mode": reports the guard counters and model integrity. */
export async function verifyOfflineMode(guard: EgressGuard, baseDir: string): Promise<string> {
  const stats = guard.stats()
  const allowed = guard.describe()
  const model = embeddingModel()
  const state = summarize(await verifyModel(model, modelDirectory(baseDir, EMBEDDING_MODEL_ID)))
  const stateText =
    state === 'verified' ? 'installed, SHA-256 verified' : state === 'corrupt' ? 'CORRUPT — will be re-downloaded' : 'not installed'
  const summary =
    `Aegis network guard: ${stats.allowed} allowed and ${stats.blocked} blocked request(s) since startup. ` +
    `Embedding model: ${stateText}.`
  const detail = [
    `Only these ${allowed.urls.length} pinned files may ever be downloaded:`,
    ...allowed.urls.map((u) => `  • ${u}`),
    `Redirects allowed only to hosts ending in: ${allowed.redirectHostSuffixes.join(', ')}`,
    stats.lastBlocked ? `Last blocked: ${stats.lastBlocked.url} (${stats.lastBlocked.reason}) at ${stats.lastBlocked.at}` : 'No request has been blocked.',
    'Secret detection, indexing and search make no network requests.',
  ].join('\n')
  await vscode.window.showInformationMessage(summary, { modal: true, detail })
  return summary
}

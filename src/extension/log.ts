import * as vscode from 'vscode'

/**
 * Levelled logging to the "Aegis" output channel. The level is controlled by
 * VS Code's "Developer: Set Log Level…" command. Callers must never pass raw
 * secrets or source code — only masked previews, counts, paths and timings.
 */
export interface Logger {
  error(msg: string, err?: unknown): void
  warn(msg: string): void
  info(msg: string): void
  debug(msg: string): void
  dispose(): void
}

export function createLogger(): Logger {
  const channel = vscode.window.createOutputChannel('Aegis', { log: true })
  return {
    error: (msg, err) => channel.error(err instanceof Error ? `${msg}: ${err.message}` : msg),
    warn: (msg) => channel.warn(msg),
    info: (msg) => channel.info(msg),
    debug: (msg) => channel.debug(msg),
    dispose: () => channel.dispose(),
  }
}

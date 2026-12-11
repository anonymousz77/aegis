/**
 * `npm run download-model` — fetches the pinned embedding model for local
 * development and integration tests, using the same guard and verified
 * downloader as the extension. Destination: $AEGIS_MODEL_DIR or ./.aegis/models.
 */
import * as path from 'node:path'
import { createGuard, embeddingModel, embeddingModelPaths, ensureModel, modelDirectory, EMBEDDING_MODEL_ID } from '../net'

export function defaultModelBaseDir(): string {
  return process.env.AEGIS_MODEL_DIR ?? path.resolve(process.cwd(), '.aegis', 'models')
}

export async function ensureEmbeddingModel(baseDir = defaultModelBaseDir()): Promise<ReturnType<typeof embeddingModelPaths>> {
  await ensureModel(createGuard(), embeddingModel(), modelDirectory(baseDir, EMBEDDING_MODEL_ID), {
    onProgress: (p) => {
      if (p.received === p.total) process.stdout.write(`[download-model] ${p.file}: ${p.total} bytes verified\n`)
    },
  })
  return embeddingModelPaths(baseDir)
}

if (require.main === module) {
  ensureEmbeddingModel()
    .then((paths) => process.stdout.write(`[download-model] ready: ${JSON.stringify(paths)}\n`))
    .catch((err: unknown) => {
      process.stderr.write(`[download-model] ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    })
}

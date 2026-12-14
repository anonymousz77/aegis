import * as path from 'node:path'
import rawManifest from './manifest.json'
import { EgressGuard, type Transport } from './guard'
import { findModel, manifestUrls, parseManifest, type ModelManifest, type NetManifest } from './manifest'

export { EgressGuard, EgressBlockedError, httpsTransport, createHttpsTransport, type GuardStats, type Transport } from './guard'
export { downloadFile, ensureModel, installModel, verifyModel, IntegrityError, type FileStatus, type DownloadProgress } from './downloader'
export { parseManifest, findModel, manifestUrls, type ManifestFile, type ModelManifest, type NetManifest } from './manifest'

export const EMBEDDING_MODEL_ID = 'all-MiniLM-L6-v2-int8'

/** The committed manifest, validated at load time. */
export const NET_MANIFEST: NetManifest = parseManifest(rawManifest)

export function embeddingModel(): ModelManifest {
  return findModel(NET_MANIFEST, EMBEDDING_MODEL_ID)
}

/** Builds the guard that allows exactly the manifest's URLs. */
export function createGuard(transport?: Transport, manifest: NetManifest = NET_MANIFEST): EgressGuard {
  return new EgressGuard({
    allowedUrls: manifestUrls(manifest),
    allowedRedirectHostSuffixes: manifest.allowedRedirectHostSuffixes,
    transport,
  })
}

export function modelDirectory(baseDir: string, modelId: string): string {
  return path.join(baseDir, modelId)
}

export interface EmbeddingModelPaths {
  onnxPath: string
  tokenizerJsonPath: string
  tokenizerConfigPath: string
}

export function embeddingModelPaths(baseDir: string): EmbeddingModelPaths {
  const dir = modelDirectory(baseDir, EMBEDDING_MODEL_ID)
  return {
    onnxPath: path.join(dir, 'onnx', 'model_int8.onnx'),
    tokenizerJsonPath: path.join(dir, 'tokenizer.json'),
    tokenizerConfigPath: path.join(dir, 'tokenizer_config.json'),
  }
}

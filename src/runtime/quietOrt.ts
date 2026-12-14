/**
 * Switches off the telemetry of ONNX Runtime.
 *
 * Microsoft's official native builds report usage to Microsoft over HTTPS unless
 * `ORT_DISABLE_TELEMETRY` is set before the library starts (docs/Privacy.md there).
 * The library reads the environment of the process. A worker thread only has a copy
 * of it, so the main thread has to set the variable before it starts a worker.
 * The WebAssembly build contains no telemetry.
 */
import { isMainThread } from 'node:worker_threads'

const SWITCH = 'ORT_DISABLE_TELEMETRY'

/** Call on the main thread before anything loads the native runtime or starts a worker. */
export function silenceOrt(): void {
  process.env[SWITCH] = '1'
}

/** Throws in a worker whose main thread did not call `silenceOrt`; the caller then uses WebAssembly. */
export function assertOrtSilenced(mainThread: boolean = isMainThread): void {
  if (mainThread) silenceOrt()
  else if (process.env[SWITCH] !== '1') throw new Error('the telemetry of the native ONNX Runtime is not switched off')
}

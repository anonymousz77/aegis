/** Entry point of the `aegis` binary (bundled to cli/dist/aegis.cjs). */
import { keepAlive } from '../runtime/keepAlive'
import { main } from './main'
import { loadCliStage2 } from './stage2'

const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb'

keepAlive(() =>
  main(process.argv.slice(2), {
    cwd: process.cwd(),
    stdout: (s) => void process.stdout.write(s),
    stderr: (s) => void process.stderr.write(s),
    color,
    env: process.env,
    loadStage2: () => loadCliStage2(__dirname, (msg) => void process.stderr.write(msg)),
  })
).then(
  (code) => {
    // exitCode (not exit()) lets piped stdout drain before the process ends.
    process.exitCode = code
  },
  (err: unknown) => {
    process.stderr.write(`aegis: ${(err as Error).stack ?? String(err)}\n`)
    process.exitCode = 2
  }
)

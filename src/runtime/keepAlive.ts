/**
 * Runs `work` with something in the event loop.
 *
 * While nothing but a WebAssembly compilation is pending, the loop is empty, and
 * Node.js then blocks the thread until every background task of the process is
 * done. In the Node.js of older editors that wait can last forever, because such a
 * task may itself wait for the blocked thread (nodejs/node#47452). The search worker
 * in VS Code 1.85 hung this way in 5 of 53 starts on a cold computer.
 */
export async function keepAlive<T>(work: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => undefined, 2 ** 30)
  try {
    return await work()
  } finally {
    clearInterval(timer)
  }
}

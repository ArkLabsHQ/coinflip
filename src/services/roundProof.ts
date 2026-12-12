/** Only the requested round goes to the verifier. All ticket data stays in the page. */
export function requestRoundProof(round: number, done: (randomness?: string) => void) {
  let worker: Worker | undefined
  let active = true
  const timer = setTimeout(() => finish(), 12_000)
  function stop() {
    if (!active) return
    active = false
    clearTimeout(timer)
    worker?.terminate()
  }
  function finish(randomness?: string) {
    if (!active) return
    stop()
    done(randomness)
  }
  try {
    worker = new Worker(new URL('./wagerProof.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => {
      if (data?.round === round && data.verified === true && typeof data.randomness === 'string' &&
        /^[0-9a-f]{64}$/.test(data.randomness)) finish(data.randomness)
      else finish()
    }
    worker.onerror = worker.onmessageerror = () => finish()
    worker.postMessage(round)
  } catch {
    finish()
  }
  return stop
}

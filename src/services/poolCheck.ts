import type { PoolActivityReport } from 'arkade-coinflip/dist/pool-activity.js'
import type { PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'

export interface PoolEvidence {
  descriptor: PoolGameDescriptor
  snapshot: PoolGameSnapshot
}

export type PoolCheckResult = 'verified' | 'mismatch' | 'changed' | 'unavailable'
export interface PoolCheckRequest extends PoolEvidence { activity: PoolActivityReport }

export function requestPoolCheck(evidence: PoolEvidence, activity: PoolActivityReport, done: (result: PoolCheckResult) => void) {
  let worker: Worker | undefined
  let active = true
  const timer = setTimeout(() => finish('unavailable'), 30_000)
  function stop() {
    if (!active) return
    active = false
    clearTimeout(timer)
    worker?.terminate()
  }
  function finish(result: PoolCheckResult) {
    if (!active) return
    stop()
    done(result)
  }
  try {
    worker = new Worker(new URL('./poolCheck.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => finish(data === 'verified' || data === 'changed' || data === 'mismatch' ? data : 'unavailable')
    worker.onerror = worker.onmessageerror = () => finish('unavailable')
    // Vue proxies cannot cross the worker boundary. These three inputs are public JSON.
    const request: PoolCheckRequest = { descriptor: evidence.descriptor, snapshot: evidence.snapshot, activity }
    worker.postMessage(JSON.parse(JSON.stringify(request)))
  } catch {
    finish('unavailable')
  }
  return stop
}

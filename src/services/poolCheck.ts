import type { BeaconAdmission } from 'arkade-coinflip/beacon-vault'
import type { WagerTimelineData } from './beaconReceiptLookup'
import type { PoolActivityReport, PoolShareLot } from 'arkade-coinflip/dist/pool-activity.js'
import type { PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'

export interface PoolEvidence {
  descriptor: PoolGameDescriptor
  snapshot: PoolGameSnapshot
}

export type PoolCheckResult = 'verified' | 'mismatch' | 'changed' | 'unavailable'
export interface PendingTicket { admission: BeaconAdmission; timeline: WagerTimelineData }
type Query = { activity: PoolActivityReport } | { lots: PoolShareLot[] } | { ticket: PendingTicket }
export type PoolCheckRequest = PoolEvidence & Query
export type PositionCosts = (bigint | undefined)[] | 'changed' | 'unavailable'

export function requestPoolCheck(evidence: PoolEvidence, activity: PoolActivityReport, done: (result: PoolCheckResult) => void) {
  return verify(evidence, { activity }, done)
}

export function requestTicketCheck(evidence: PoolEvidence, ticket: PendingTicket, done: (result: PoolCheckResult) => void) {
  return verify(evidence, { ticket }, done)
}

function verify(evidence: PoolEvidence, query: Exclude<Query, { lots: PoolShareLot[] }>, done: (result: PoolCheckResult) => void) {
  return requestIndexCheck(evidence, query, data => {
    done(data === 'verified' || data === 'changed' || data === 'mismatch' ? data : 'unavailable')
  })
}

export function requestPositionCosts(evidence: PoolEvidence, lots: PoolShareLot[], done: (result: PositionCosts) => void) {
  const inputs = lots.map(({ txid, vout, shares }) => ({ txid, vout, shares }))
  return requestIndexCheck(evidence, { lots: inputs }, data => {
    if (Array.isArray(data) && data.length === inputs.length &&
        data.every(cost => cost === undefined || (typeof cost === 'bigint' && cost > 0n))) done(data)
    else done(data === 'changed' ? 'changed' : 'unavailable')
  })
}

function requestIndexCheck(evidence: PoolEvidence, query: Query, done: (data: unknown) => void) {
  let worker: Worker | undefined
  let active = true
  const timer = setTimeout(() => finish('unavailable'), 30_000)
  function stop() {
    if (!active) return
    active = false
    clearTimeout(timer)
    worker?.terminate()
  }
  function finish(result: unknown) {
    if (!active) return
    stop()
    done(result)
  }
  try {
    worker = new Worker(new URL('./poolCheck.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => finish(data)
    worker.onerror = worker.onmessageerror = () => finish('unavailable')
    // Strip Vue proxies from the public JSON. Lot units travel as structured-cloned bigints.
    const plain = JSON.parse(JSON.stringify(evidence)) as PoolEvidence
    const request: PoolCheckRequest = 'lots' in query ? { ...plain, lots: query.lots }
      : { ...plain, ...JSON.parse(JSON.stringify(query)) }
    worker.postMessage(request)
  } catch {
    finish('unavailable')
  }
  return stop
}

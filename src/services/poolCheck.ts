import type { BeaconAdmission, BeaconReceiptEvidence, FlipReceipt } from 'arkade-coinflip/beacon-vault'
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
export type PoolCheckRequest = (PoolEvidence & Query) | { descriptor: PoolGameDescriptor; receipt: FlipReceipt }
export type SettlementCheck = BeaconReceiptEvidence | 'unavailable' | 'mismatch'
export type PositionCosts = (bigint | undefined)[] | 'changed' | 'unavailable'

export function requestPoolCheck(evidence: PoolEvidence, activity: PoolActivityReport, done: (result: PoolCheckResult) => void) {
  return verify(evidence, { activity }, done)
}

export function requestTicketCheck(evidence: PoolEvidence, ticket: PendingTicket, done: (result: PoolCheckResult) => void) {
  return verify(evidence, { ticket }, done)
}

function verify(evidence: PoolEvidence, query: Exclude<Query, { lots: PoolShareLot[] }>, done: (result: PoolCheckResult) => void) {
  return requestIndexCheck({ ...evidence, ...query }, data => {
    done(data === 'verified' || data === 'changed' || data === 'mismatch' ? data : 'unavailable')
  })
}

export function requestSettlementCheck(descriptor: PoolGameDescriptor, receipt: FlipReceipt, done: (result: SettlementCheck) => void) {
  return requestIndexCheck({ descriptor, receipt }, data => {
    if (data === 'mismatch') return done(data)
    const result = data as Partial<BeaconReceiptEvidence> | undefined
    if (result?.orderTxid !== receipt.orderTxid || result?.settlementTxid !== receipt.txid ||
        result?.round !== receipt.round || result.slot !== receipt.slot || result.code !== receipt.code ||
        result.stakeSats !== receipt.stakeSats || !/^[a-f0-9]{64}$/.test(result.admissionTxid ?? '') ||
        !/^[a-f0-9]{64}$/.test(result.headTxid ?? '')) return done('unavailable')
    done(result as BeaconReceiptEvidence)
  })
}

export function requestPositionCosts(evidence: PoolEvidence, lots: PoolShareLot[], done: (result: PositionCosts) => void) {
  const inputs = lots.map(({ txid, vout, shares }) => ({ txid, vout, shares }))
  return requestIndexCheck({ ...evidence, lots: inputs }, data => {
    if (Array.isArray(data) && data.length === inputs.length &&
        data.every(cost => cost === undefined || (typeof cost === 'bigint' && cost > 0n))) done(data)
    else done(data === 'changed' ? 'changed' : 'unavailable')
  })
}

function requestIndexCheck(request: PoolCheckRequest, done: (data: unknown) => void) {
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
    if ('lots' in request) {
      const { lots, ...evidence } = request
      worker.postMessage({ ...JSON.parse(JSON.stringify(evidence)), lots })
    } else worker.postMessage(JSON.parse(JSON.stringify(request)))
  } catch {
    finish('unavailable')
  }
  return stop
}

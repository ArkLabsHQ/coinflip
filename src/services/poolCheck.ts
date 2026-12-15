import type { BeaconAdmission, BeaconReceiptEvidence, FlipReceipt } from 'arkade-coinflip/beacon-vault'
import type { WagerTimelineData } from './beaconReceiptLookup'
import type { PoolActivityReport, PoolShareLot, readRetiredPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import type { PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'
import type { AdmissionRecovery } from 'arkade-coinflip/dist/quicknet-check.js'

export type { AdmissionRecovery }

export interface PoolEvidence {
  descriptor: PoolGameDescriptor
  snapshot: PoolGameSnapshot
  peerSnapshot?: PoolGameSnapshot
  gameSnapshots?: PoolGameSnapshot[]
}

export type PoolCheckResult = 'verified' | 'mismatch' | 'changed' | 'unavailable'
export interface PendingTicket { admission: BeaconAdmission; timeline: WagerTimelineData }
export interface RejectedBatch { txid: string; round: number }
type PublicCheck = { activity: PoolActivityReport } | { ticket: PendingTicket } | { rejectedBatch: RejectedBatch } |
  { admissionRecovery: AdmissionRecovery } | { checkedAdmissionAfter: number }
type Query = PublicCheck | { lots: PoolShareLot[] }
export type PoolCheckRequest = (PoolEvidence & Query) | { descriptor: PoolGameDescriptor; receipt: FlipReceipt } |
  { descriptor: PoolGameDescriptor; retiredBatch: RejectedBatch } | { descriptor: PoolGameDescriptor; retirement: true }
export type SettlementCheck = BeaconReceiptEvidence | 'unavailable' | 'mismatch'
export type PositionCosts = (bigint | undefined)[] | 'changed' | 'unavailable'
export interface VerifiedBatchCheck { verifiedBatchTxids: string[] }
export type RetiredPoolActivity = Awaited<ReturnType<typeof readRetiredPoolActivity>>
export interface RetirementCheck { retirement: RetiredPoolActivity }

function isVerifiedBatchCheck(data: unknown, target: string): data is VerifiedBatchCheck {
  const aliases = (data as Partial<VerifiedBatchCheck> | null)?.verifiedBatchTxids
  if (!Array.isArray(aliases) || !aliases.includes(target)) return false
  const ids = new Set<unknown>(aliases)
  if (ids.size !== aliases.length) return false
  for (const id of ids) {
    if (typeof id !== 'string' || id.length !== 64 || !/^[a-f0-9]{64}$/.test(id)) return false
  }
  return true
}

function verifiedRetirement(data: unknown): RetiredPoolActivity | undefined {
  const report = (data as Partial<RetirementCheck> | null)?.retirement
  if (!report || report.supply !== '0' || report.equitySats !== '0' || report.lockedStakeSats !== '0' ||
      report.lastIdleTxid === report.burnTxid ||
      ![report.lastIdleTxid, report.burnTxid].every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))) return
  const { initialSats, initialSupply, sharesBurned, finalWithdrawalSats, depositsSats, withdrawalsSats,
    feesSats, stakedSats, paidSats, gamePnlSats } = report
  const positive = [initialSats, initialSupply, sharesBurned, finalWithdrawalSats]
  const nonnegative = [depositsSats, withdrawalsSats, feesSats, stakedSats, paidSats]
  if (!positive.every(value => typeof value === 'string' && /^[1-9]\d{0,31}$/.test(value)) ||
      !nonnegative.every(value => typeof value === 'string' && /^(0|[1-9]\d{0,31})$/.test(value)) ||
      typeof gamePnlSats !== 'string' || !/^(0|-?[1-9]\d{0,31})$/.test(gamePnlSats)) return
  const pnl = BigInt(gamePnlSats), withdrawals = BigInt(withdrawalsSats)
  if (BigInt(finalWithdrawalSats) > withdrawals || pnl !== BigInt(stakedSats) - BigInt(paidSats) ||
      BigInt(initialSats) + BigInt(depositsSats) + pnl !== withdrawals) return
  return report
}

export function requestRetiredPoolCheck(descriptor: PoolGameDescriptor, done: (report: RetiredPoolActivity | undefined) => void) {
  return requestIndexCheck({ descriptor, retirement: true }, data => done(verifiedRetirement(data)))
}

export function requestPoolCheck(evidence: PoolEvidence, activity: PoolActivityReport, done: (result: PoolCheckResult) => void) {
  return verify(evidence, { activity }, done)
}

export function requestTicketCheck(evidence: PoolEvidence, ticket: PendingTicket, done: (result: PoolCheckResult) => void) {
  return verify(evidence, { ticket }, done)
}

function verify(evidence: PoolEvidence, query: PublicCheck, done: (result: PoolCheckResult) => void) {
  return requestIndexCheck({ ...evidence, ...query }, data => {
    done(data === 'verified' || data === 'changed' || data === 'mismatch' ? data : 'unavailable')
  })
}

export function requestBatchRecoveryCheck(evidence: PoolEvidence, rejectedBatch: RejectedBatch,
  done: (result: PoolCheckResult, aliases?: string[]) => void) {
  return requestIndexCheck({ ...evidence, rejectedBatch }, data => {
    if (isVerifiedBatchCheck(data, rejectedBatch.txid)) return done('verified', data.verifiedBatchTxids)
    done(data === 'verified' || data === 'changed' || data === 'mismatch' ? data : 'unavailable')
  })
}

export function requestRetiredBatchRecoveryCheck(descriptor: PoolGameDescriptor, retiredBatch: RejectedBatch,
  done: (result: PoolCheckResult, aliases?: string[]) => void) {
  return requestIndexCheck({ descriptor, retiredBatch }, data => {
    if (isVerifiedBatchCheck(data, retiredBatch.txid)) return done('verified', data.verifiedBatchTxids)
    done(data === 'changed' || data === 'mismatch' ? data : 'unavailable')
  })
}

export function requestAdmissionRecoveryCheck(evidence: PoolEvidence, admissionRecovery: AdmissionRecovery,
  done: (result: PoolCheckResult) => void) {
  return verify(evidence, { admissionRecovery }, done)
}

export function requestCheckedAdmissionCheck(evidence: PoolEvidence, checkedAdmissionAfter: number,
  done: (result: PoolCheckResult) => void) {
  return verify(evidence, { checkedAdmissionAfter }, done)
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

let serial = 0
let idle: { worker: Worker; descriptor: string; timeout: ReturnType<typeof setTimeout> } | undefined

function takeWorker(descriptor: string) {
  const prior = idle
  if (prior) {
    idle = undefined
    clearTimeout(prior.timeout)
    if (prior.descriptor === descriptor) return prior.worker
    prior.worker.terminate()
  }
  return new Worker(new URL('./poolCheck.worker.ts', import.meta.url), { type: 'module' })
}

function retainWorker(worker: Worker, descriptor: string) {
  if (idle) {
    clearTimeout(idle.timeout)
    idle.worker.terminate()
  }
  const discard = () => {
    if (idle?.worker !== worker) return
    clearTimeout(idle.timeout)
    idle = undefined
    worker.terminate()
  }
  worker.onmessage = null
  worker.onerror = worker.onmessageerror = discard
  idle = { worker, descriptor, timeout: setTimeout(discard, 60_000) }
}

function requestIndexCheck(request: PoolCheckRequest, done: (data: unknown) => void) {
  const id = ++serial
  let descriptor: string
  let worker: Worker | undefined
  let active = true
  const timer = setTimeout(() => finish('unavailable'), 30_000)
  function stop(reuse = false) {
    if (!active) return
    active = false
    clearTimeout(timer)
    if (worker && reuse) retainWorker(worker, descriptor)
    else worker?.terminate()
    worker = undefined
  }
  function finish(result: unknown) {
    if (!active) return
    const batch = 'rejectedBatch' in request ? request.rejectedBatch : 'retiredBatch' in request ? request.retiredBatch : undefined
    const reusable = 'retirement' in request ? !!verifiedRetirement(result) :
      result === 'verified' && !('retiredBatch' in request) || !!batch && isVerifiedBatchCheck(result, batch.txid)
    stop(reusable)
    done(result)
  }
  try {
    descriptor = JSON.stringify(request.descriptor)
    worker = takeWorker(descriptor)
    worker.onmessage = ({ data }) => {
      if (data?.id === id) finish(data.result)
    }
    worker.onerror = worker.onmessageerror = () => finish('unavailable')
    // Strip Vue proxies from the public JSON. Lot units travel as structured-cloned bigints.
    if ('lots' in request) {
      const { lots, ...evidence } = request
      worker.postMessage({ id, request: { ...JSON.parse(JSON.stringify(evidence)), lots } })
    } else worker.postMessage({ id, request: JSON.parse(JSON.stringify(request)) })
  } catch {
    finish('unavailable')
  }
  return () => stop()
}

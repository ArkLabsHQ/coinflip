import { arcadeApi, archivedPool, poolId } from './arcadeLane'
import { acceptsDeployment } from './mutinynet'
import { rememberHistoryVault } from './walletPools'
import { drawProofFor } from './drawProof'
import { drandLabel, type DrandChain } from './drandChain'
import { guestRequest } from './guestRequest'
import { isRecoveryOnlyVault, poolRenewalSchedule, reportedPoolWatch, type PoolRenewalWatch } from 'arkade-coinflip'
import { fundedBeaconExposure, gameForBet, maxBeaconStake, MIN_STAKE, settlementDelayed, type FlipReceipt } from 'arkade-coinflip/beacon-market'
import type { BeaconSettlementIssue } from 'arkade-coinflip/beacon-vault'
import type { PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'
import type { AdmissionRecovery, PoolEvidence, RejectedBatch } from './poolCheck'
import type { QueuedLiquidity, ShareLotOutpoint } from './beaconLiquidity'

export interface VaultRenewalInfo {
  txid: string
  schedule: ReturnType<typeof poolRenewalSchedule>
  funded: boolean
  watch?: Pick<PoolRenewalWatch, 'status' | 'checkedAt'>
}

function renewalInfo(snapshot: PoolGameSnapshot, state: PublicState): VaultRenewalInfo | undefined {
  const { outpoint } = snapshot
  if (outpoint?.vout !== 0 || !/^[a-f0-9]{64}$/.test(outpoint.txid)) return
  const head = { txid: outpoint.txid, funded: snapshot.phase === 'funded', watch: reportedPoolWatch(state, snapshot) }
  try { return { ...head, schedule: poolRenewalSchedule(snapshot) } }
  catch { return { ...head, schedule: { kind: 'unknown' } } }
}

type ShareLot = ShareLotOutpoint & { shares: bigint; ready: boolean; value?: number }
export interface TableStatus {
  /** The wallet reconstructed this vault from Arkade independently of the current pool. */
  savedVault?: 'unconfigured' | 'different' | 'offline'
  receiptVault?: PoolGameDescriptor
  poolHead?: string
  renewal?: VaultRenewalInfo
  poolEvidence?: PoolEvidence
  available: boolean
  admissionPause?: 'unsupported-proof' | 'recovery-only' | 'keeper-delayed'
  admissionRejectedAt?: number
  admissionRecovery?: AdmissionRecovery
  admissionRecoveryReady?: boolean
  rejectedBatch?: RejectedBatch
  settlementDelayed?: boolean
  draw?: {
    round: number
    drand?: DrandChain
    admittedAt?: number
    drawProof?: ReturnType<typeof drawProofFor>
    issue?: BeaconSettlementIssue
    issueAt?: number
    delayed: boolean
    exposure?: ReturnType<typeof fundedBeaconExposure>
  }
  missingSnapshot?: 'unconfigured' | 'offline' | 'indexing' | 'recovering'
  reason?: string
  navSats: number
  supply: bigint
  shareLots: ShareLot[]
  minStakeSats: number
  maxStakeSats: number
  maxStakeBps?: number
  edgeBps: number
  depositFeeBps: number
  withdrawalFeeBps: number
  busy: boolean
  shareAssetId: string
  expiresAt?: number
  /** Public candidates only. Check the draw and edge before displaying any result. */
  recent: FlipReceipt[]
  funding?: { fresh: number[]; renewable: number[] }
  pending?: string
  liquidityPending?: boolean
  liquidityOrder?: QueuedLiquidity
  /** A digest for recovery. Null means the wallet journal was read and is empty. */
  liquidityRevision?: string | null
}
export interface PublicState {
  admissionPause?: TableStatus['admissionPause']
  admissionRejectedAt?: number
  admissionRecovery?: AdmissionRecovery
  renewalWatch?: PoolRenewalWatch
  drawProof?: unknown
  settlementIssue?: BeaconSettlementIssue
  settlementIssueAt?: number
  rejectedBatch?: RejectedBatch
  status?: 'unconfigured' | 'ready' | 'busy' | 'delayed' | 'unavailable' | 'paused'
  descriptor: PoolGameDescriptor | null
  snapshot: PoolGameSnapshot | null
  recent: FlipReceipt[]
}

export const unavailable: TableStatus = { available: false, navSats: 0, supply: 0n, shareLots: [], minStakeSats: MIN_STAKE,
  maxStakeSats: 0, edgeBps: 0, depositFeeBps: 0, withdrawalFeeBps: 0, busy: false, shareAssetId: '', recent: [] }

function reportedRejection(batch?: RejectedBatch) {
  if (typeof batch?.txid !== 'string' || !/^[a-f0-9]{64}$/.test(batch.txid) ||
      !Number.isSafeInteger(batch.round) || batch.round < 1 || batch.round > 0xffffffff) return
  return { txid: batch.txid, round: batch.round }
}

function validTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000
}

function reportedAdmissionRecovery(value?: AdmissionRecovery): AdmissionRecovery | undefined {
  const { outpoint, fundedAt, rejectedAt, resumedAt, drand } = value ?? {}
  const match = typeof outpoint === 'string' && /^[a-f0-9]{64}:(0|[1-9][0-9]{0,9})$/.exec(outpoint)
  if (!match || match[0] !== outpoint || Number(match[1]) > 0xffffffff ||
      (drand !== undefined && drand !== 'evmnet') ||
      !validTime(fundedAt) || !validTime(rejectedAt) || !validTime(resumedAt) ||
      fundedAt <= rejectedAt || resumedAt < fundedAt || resumedAt - fundedAt > 15 * 60_000) return
  return { outpoint, fundedAt, rejectedAt, resumedAt, ...(drand && { drand }) }
}

function readableReceipt(receipt: FlipReceipt) {
  if (!receipt || !/^[0-9a-f]{64}$/.test(receipt.orderTxid) ||
    ![receipt.round, receipt.stakeSats, receipt.payoutSats, receipt.slot, receipt.edgeBps].every(Number.isSafeInteger)) return false
  if (!Number.isInteger(receipt.roll) || receipt.roll < 0 || receipt.roll > 63) return false
  try { gameForBet(receipt.code); return true } catch { return false }
}

function stateUrl() {
  return arcadeApi + '/api/beacon'
}

async function parseState(response: Response): Promise<PublicState> {
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) throw new Error('The beacon table is offline.')
  return response.json()
}

export async function publicState(): Promise<PublicState> {
  return parseState(await fetch(stateUrl(), { signal: AbortSignal.timeout(8000), cache: 'no-store' }))
}

export async function readGuestTable() {
  return projectTable(await parseState(await guestRequest(stateUrl())))
}

// Only the connected reader may supply an independently indexed head and wallet fields.
// Keep the original API snapshot separate so stale keeper errors cannot cross batches.
export function projectTable(state: PublicState, snapshot = state.snapshot, account?: {
  direct?: boolean
  pending?: string
  shareLots?: TableStatus['shareLots']
  liquidityPending?: boolean
  funding?: TableStatus['funding']
}, lane = poolId): TableStatus {
  const { pending, shareLots = [], liquidityPending = false, direct = false, funding } = account ?? {}
  const { descriptor, recent } = state
  if (descriptor?.beacon?.games !== 2) {
    if (!descriptor && state.status === 'unconfigured') {
      return { ...unavailable, pending, missingSnapshot: 'unconfigured', reason: 'The Arcade pool is waiting for its initial funding.' }
    }
    return { ...unavailable, pending, reason: 'No Arcade vault is open on this network.' }
  }
  const approved = acceptsDeployment(descriptor, lane)
  const { drand } = descriptor.beacon
  if (drand !== undefined && drand !== 'evmnet') return { ...unavailable, pending, reason: 'Unsupported drand chain.' }
  const rejectedBatch = reportedRejection(state.rejectedBatch)
  if (!approved && !direct) return { ...unavailable, pending, reason: 'This vault does not match the approved pool.' }
  if (approved && !direct) rememberHistoryVault(lane, descriptor)
  const recoveryOnly = archivedPool || direct || isRecoveryOnlyVault(descriptor)
  const admissionPause = recoveryOnly || state.admissionPause === 'recovery-only' ? 'recovery-only'
    : rejectedBatch || state.admissionPause === 'unsupported-proof' ? 'unsupported-proof'
      : state.admissionPause === 'keeper-delayed' ? 'keeper-delayed' : state.status === 'paused' ? 'recovery-only' : undefined
  const checked = approved && !direct && descriptor.beacon.admissionProof === 1
  const admissionRejectedAt = checked && !rejectedBatch && admissionPause === 'unsupported-proof' && validTime(state.admissionRejectedAt)
    ? state.admissionRejectedAt : undefined
  const admissionRecoveryReady = checked && !admissionPause && state.status === 'ready' &&
    snapshot?.phase === 'idle' && snapshot.readyForOperations
  const admissionRecovery = admissionRecoveryReady ? reportedAdmissionRecovery(state.admissionRecovery) : undefined
  const plays = Array.isArray(recent) ? recent.slice(0, 30).filter(row => readableReceipt(row) && row.drand === drand) : []
  if (!snapshot) return { ...unavailable, recent: plays, pending, admissionPause, admissionRejectedAt, rejectedBatch, liquidityPending, receiptVault: descriptor, shareAssetId: descriptor.shareAssetId,
    edgeBps: descriptor.minHouseEdgeBps, missingSnapshot: 'indexing', reason: 'Waiting for the indexed vault.' }
  const navSats = Number(snapshot.navSats), maxStakeSats = maxBeaconStake(navSats, descriptor.maxStakeBps)
  const sameBatch = snapshot.phase === 'funded' && snapshot.batch && state.snapshot?.batch?.round === snapshot.batch.round &&
    state.snapshot.outpoint?.txid === snapshot.outpoint?.txid && state.snapshot.outpoint?.vout === snapshot.outpoint?.vout
  const issue = sameBatch && snapshot.outpoint && (state.settlementIssue === 'unsupported-proof' || state.settlementIssue === 'proof-unavailable')
    ? state.settlementIssue : undefined
  const checkedAt = state.settlementIssueAt
  const issueAt = issue && checkedAt && Number.isSafeInteger(checkedAt) && checkedAt > 0 && checkedAt <= 8640000000000
    ? checkedAt : undefined
  const round = snapshot.phase === 'funded' && snapshot.batch && Number.isSafeInteger(snapshot.batch.round) &&
    snapshot.batch.round > 0 && snapshot.batch.round <= 0xffffffff ? snapshot.batch.round : undefined
  let exposure: ReturnType<typeof fundedBeaconExposure> | undefined
  if (round) {
    try { exposure = fundedBeaconExposure(descriptor, snapshot) } catch { /* Preserve recovery while the head is inconsistent. */ }
  }
  const inconsistent = snapshot.phase === 'funded' && !exposure
  const delayed = !!round && (settlementDelayed(round, undefined, drand) || (state.status === 'delayed' && !!sameBatch))
  const reason = issue === 'unsupported-proof' ? 'The operator could not verify the draw signature. The original round stays locked while settlement retries.'
    : issue === 'proof-unavailable' ? `Waiting for a verified draw from ${drandLabel(drand)}. The original round stays locked.`
      : 'Settlement is delayed. New wagers and pool transfers are paused. Saved tickets can still be checked.'
  return {
    receiptVault: descriptor, admissionPause, admissionRejectedAt,
    admissionRecovery: admissionRecovery?.drand === drand ? admissionRecovery : undefined, admissionRecoveryReady, rejectedBatch,
    poolHead: snapshot.outpoint?.txid,
    renewal: inconsistent ? undefined : renewalInfo(snapshot, state),
    poolEvidence: snapshot.outpoint && !inconsistent ? { descriptor, snapshot } : undefined,
    available: snapshot.readyForOperations && !delayed && !inconsistent, settlementDelayed: delayed,
    draw: round ? { round, ...(drand && { drand }), admittedAt: snapshot.admittedAt, issue, issueAt, delayed, exposure,
      drawProof: sameBatch && snapshot.outpoint?.vout === 0 ? drawProofFor(round, state.drawProof, drand) : undefined } : undefined,
    reason: inconsistent ? 'The pending stakes could not be reconciled. Saved wagers can still be checked.'
      : delayed ? reason : snapshot.recoveryReason ??
      (direct ? 'Using your saved vault. Your wallet connects directly to Arkade.' : undefined),
    navSats, maxStakeSats, minStakeSats: MIN_STAKE, maxStakeBps: descriptor.maxStakeBps,
    shareLots, supply: BigInt(snapshot.supply), busy: snapshot.phase !== 'idle', shareAssetId: descriptor.shareAssetId,
    edgeBps: descriptor.minHouseEdgeBps, depositFeeBps: descriptor.beacon.depositFeeBps,
    withdrawalFeeBps: descriptor.beacon.withdrawalFeeBps, expiresAt: snapshot.expiresAt ?? undefined,
    pending, liquidityPending, funding, recent: plays,
  }
}

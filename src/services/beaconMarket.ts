import { arcadeApi, archivedPool, poolId } from './arcadeLane'
import { acceptsDeployment } from './mutinynet'
import { rememberHistoryVault } from './walletPools'
import { drawProofFor } from './drawProof'
import { drandLabel, type DrandChain } from './drandChain'
import { guestRequest, PublicReadRateLimit } from './guestRequest'
import { isRecoveryOnlyVault, poolRenewalSchedule, reportedPoolWatch, type PoolRenewalWatch } from 'arkade-coinflip'
import { elasticDescriptors, pairedDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'
import { elasticEvidence, elasticHead } from './elasticPool'
import { fundedBeaconExposure, gameForBet, maxBeaconStake, MIN_STAKE, settlementDelayed, type FlipReceipt } from 'arkade-coinflip/beacon-market'
import type { BeaconSettlementIssue } from 'arkade-coinflip/beacon-vault'
import type { PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'
import type { AdmissionRecovery, PoolEvidence, RejectedBatch } from './poolCheck'
import type { QueuedLiquidity, ShareLotOutpoint } from './beaconLiquidity'

export interface VaultRenewalInfo {
  txid: string
  vout?: number
  schedule: ReturnType<typeof poolRenewalSchedule>
  funded: boolean
  watch?: Pick<PoolRenewalWatch, 'status' | 'checkedAt'>
}

function renewalInfo(snapshot: PoolGameSnapshot, state: PublicState): VaultRenewalInfo | undefined {
  const { outpoint } = snapshot
  if (state.descriptor?.beacon.elasticDirect === 1) {
    if (!elasticHead(state.descriptor, snapshot)) return
  } else if ((outpoint?.vout !== 0 && (state.descriptor?.beacon.pairedDirect !== 1 || outpoint?.vout !== 2)) ||
      !/^[a-f0-9]{64}$/.test(outpoint.txid)) return
  const head = { txid: outpoint.txid, ...(outpoint.vout !== 0 && { vout: outpoint.vout }),
    funded: snapshot.phase === 'funded', watch: reportedPoolWatch({ ...state, descriptor: state.descriptor ?? undefined }, snapshot) }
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
  /** Per-vault equity available to accept a new wager in a paired pool. */
  wagerNavSats?: number[]
  liquidityReady?: boolean
  liquidityBusy?: boolean
  finalWithdrawalReady?: boolean
  bankCashSats?: number
  activeCount?: number
  cashOnlyReady?: boolean
  peer?: { renewal?: VaultRenewalInfo; draw?: TableStatus['draw']; evidence?: PoolEvidence; head?: string }
  games?: Array<NonNullable<TableStatus['peer']> & { navSats: number; available: boolean; busy: boolean }>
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
  receiptVaults?: ReadonlyMap<string, PoolGameDescriptor>
  funding?: { fresh: number[]; renewable: number[] }
  pending?: string
  liquidityPending?: boolean
  liquidityOrder?: QueuedLiquidity
  /** A digest for recovery. Null means the wallet journal was read and is empty. */
  liquidityRevision?: string | null
}
export interface PublicState {
  withdrawalsOnly?: boolean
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
  peer?: PublicState
  games?: PublicState[]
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

export function sameVaultDescriptor(a: PoolGameDescriptor, b: PoolGameDescriptor) {
  const sorted = (value: object) => Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
  const key = ({ beacon, ...descriptor }: PoolGameDescriptor) => JSON.stringify([sorted(descriptor), sorted(beacon)])
  return key(a) === key(b)
}

/** Match the sibling against the immutable constructor and activation of the pinned primary. */
export function pairedPeer(state: PublicState): PublicState | undefined {
  if (state.descriptor?.beacon?.pairedDirect !== 1 || state.descriptor.beacon.elasticDirect || !state.peer?.descriptor?.beacon) return
  try {
    const [primary, peer] = pairedDescriptors(state.descriptor)
    if (sameVaultDescriptor(primary, state.descriptor) && sameVaultDescriptor(peer, state.peer.descriptor)) {
      return { ...state.peer, descriptor: peer }
    }
  } catch { /* Invalid paired policy. */ }
}

export async function publicState(): Promise<PublicState> {
  return parseState(await fetch(stateUrl(), { signal: AbortSignal.timeout(8000), cache: 'no-store' }))
}

let displayRead: { started: number; reply: Promise<PublicState> } | undefined
export function publicTableState(fresh = false): Promise<PublicState> {
  const now = Date.now()
  // The guest-to-wallet transition often starts both reads together. Share
  // an in-flight reply only during that burst. Manual probes can supersede it.
  if (!fresh && displayRead && now - displayRead.started < 1_000) return displayRead.reply
  const response = fresh
    ? fetch(stateUrl(), { signal: AbortSignal.timeout(8000), cache: 'no-store' })
    : guestRequest(stateUrl())
  const reply = response.then(response => {
    if (response.status === 429) throw new PublicReadRateLimit(response.headers.get('Retry-After'))
    return parseState(response)
  }).finally(() => {
    if (displayRead?.reply === reply) displayRead = undefined
  })
  displayRead = { started: now, reply }
  return reply
}

export async function readGuestTable(fresh = false) {
  return projectTable(await publicTableState(fresh))
}

type Account = {
  direct?: boolean
  pending?: string
  shareLots?: TableStatus['shareLots']
  liquidityPending?: boolean
  funding?: TableStatus['funding']
}

// Only the connected reader may supply an independently indexed head and wallet fields.
// Keep the original API snapshot separate so stale keeper errors cannot cross batches.
export function projectTable(state: PublicState, snapshot = state.snapshot, account?: Account,
  lane = poolId, peerSnapshot?: PoolGameSnapshot | null, gameSnapshots?: readonly (PoolGameSnapshot | undefined)[]): TableStatus {
  const main = projectLane(state, snapshot, account, lane)
  if (main.receiptVault?.beacon.pairedDirect !== 1) return main
  if (main.receiptVault.beacon.elasticDirect === 1) {
    return projectElastic(state, main, main.receiptVault, snapshot, account, lane, gameSnapshots)
  }
  const paired = pairedPeer(state)
  const indexedPeer = peerSnapshot === undefined ? paired?.snapshot : peerSnapshot
  const peer = paired && projectLane(paired, indexedPeer ?? null, account, lane, false)
  const eligible = [main, peer].filter((table): table is TableStatus =>
    !!table && table.available && !table.busy && !table.admissionPause)
  const hasCapacity = eligible.length > 0
  const canWait = [main, peer].some(table => !!table && table.available && !table.admissionPause)
  const complete = !!snapshot && !!indexedPeer && main.supply > 0n && main.supply === peer?.supply
  const liquidityBusy = snapshot?.phase === 'funded' || indexedPeer?.phase === 'funded'
  const liquidityReady = complete && !!peer && main.available && peer.available && !liquidityBusy
  const recent = [...new Map([...main.recent, ...(peer?.recent ?? [])].map(receipt => [receipt.orderTxid, receipt])).values()]
    .sort((a, b) => b.round - a.round).slice(0, 30)
  const receiptVaults = new Map<string, PoolGameDescriptor>()
  for (const lane of [main, peer]) {
    if (!lane?.receiptVault) continue
    for (const receipt of lane.recent) receiptVaults.set(receipt.orderTxid, lane.receiptVault)
  }
  return {
    ...main,
    shareLots: account?.shareLots ?? main.shareLots,
    funding: account?.funding ?? main.funding,
    poolEvidence: complete && main.poolEvidence ? { ...main.poolEvidence, peerSnapshot: indexedPeer } : undefined,
    missingSnapshot: complete ? undefined : 'indexing',
    available: canWait,
    busy: !hasCapacity && liquidityBusy,
    admissionPause: hasCapacity || canWait ? undefined : main.admissionPause ?? peer?.admissionPause,
    rejectedBatch: hasCapacity || canWait ? undefined : main.rejectedBatch,
    settlementDelayed: !hasCapacity && !canWait && (main.settlementDelayed || peer?.settlementDelayed),
    reason: !complete ? 'Waiting for both vaults to report the same share supply.'
      : canWait ? undefined : main.reason ?? peer?.reason,
    navSats: complete ? main.navSats + (peer?.navSats ?? 0) : 0,
    liquidityReady,
    liquidityBusy,
    wagerNavSats: eligible.map(lane => lane.navSats),
    maxStakeSats: Math.max(0, ...eligible.map(lane => lane.maxStakeSats)),
    peer: peer ? { renewal: peer.renewal, draw: peer.draw, evidence: peer.poolEvidence, head: peer.poolHead } : undefined,
    recent, receiptVaults,
  }
}

function projectElastic(state: PublicState, main: TableStatus, bank: PoolGameDescriptor, snapshot: PublicState['snapshot'],
  account: Account | undefined, lane: string, indexed?: readonly (PoolGameSnapshot | undefined)[]): TableStatus {
  let descriptors: PoolGameDescriptor[]
  try { descriptors = elasticDescriptors(bank) } catch { return { ...unavailable, pending: main.pending } }
  if (!sameVaultDescriptor(bank, descriptors[0])) return { ...unavailable, pending: main.pending }
  const heads: PublicState['snapshot'][] = []
  const games = descriptors.slice(1).map((descriptor, i) => {
    const reported = state.games?.[i]
    // Never use a sibling's reported pause, receipts or head for another control asset.
    const match = reported?.descriptor?.beacon && sameVaultDescriptor(descriptor, reported.descriptor)
    const view = match ? { ...reported, descriptor } : { descriptor, snapshot: null, recent: [] }
    const head = indexed ? indexed[i] : view.snapshot
    const checked = elasticHead(descriptor, head) ? head : null
    heads.push(checked)
    return projectLane(view, checked, account, lane, false)
  })
  const evidence = elasticEvidence(bank, snapshot, heads)
  const bankReady = elasticHead(bank, snapshot) && main.available && main.supply > 0n
  const active = games.filter(game => game.navSats > 0)
  const usable = active.filter(game => game.available && !game.admissionPause)
  const eligible = usable.filter(game => !game.busy)
  const liquidityBusy = games.some(game => game.busy)
  const liquidityReady = !!evidence && bankReady && !liquidityBusy && active.every(game => game.available)
  const stalled = active.some(game => !game.available || !!game.draw?.issue) ||
    (snapshot?.activeCount ?? 0) > active.length
  const receiptVaults = new Map<string, PoolGameDescriptor>()
  const receipts = new Map<string, FlipReceipt>()
  for (const game of games) {
    for (const receipt of game.recent) {
      if (!game.receiptVault) continue
      receipts.set(receipt.orderTxid, receipt)
      receiptVaults.set(receipt.orderTxid, game.receiptVault)
    }
  }
  return {
    ...main, poolEvidence: evidence, missingSnapshot: evidence ? undefined : 'indexing',
    bankCashSats: elasticHead(bank, snapshot) ? main.navSats : undefined, activeCount: snapshot?.activeCount,
    navSats: evidence ? main.navSats + active.reduce((sum, game) => sum + game.navSats, 0) : 0,
    shareLots: account?.shareLots ?? [], funding: account?.funding,
    liquidityReady, liquidityBusy, finalWithdrawalReady: liquidityReady && games.every(game => game.available),
    cashOnlyReady: bankReady && stalled && snapshot.activeCount! > 0 && main.supply > 1n,
    available: usable.length > 0, busy: !eligible.length && liquidityBusy,
    wagerNavSats: eligible.map(game => game.navSats),
    maxStakeSats: Math.max(0, ...eligible.map(game => game.maxStakeSats)),
    settlementDelayed: !usable.length && active.some(game => game.settlementDelayed),
    reason: usable.length ? undefined : main.reason ?? active.find(game => game.reason)?.reason ??
      (evidence && !active.length ? 'Waiting for the pool to open a game vault.' : undefined),
    games: games.map(game => ({ head: game.poolHead, draw: game.draw, renewal: game.renewal,
      evidence: game.poolEvidence, navSats: game.navSats, busy: game.busy,
      available: game.navSats > 0 && game.available && !game.admissionPause })),
    recent: [...receipts.values()].sort((a, b) => b.round - a.round).slice(0, 30), receiptVaults,
  }
}

function projectLane(state: PublicState, snapshot: PoolGameSnapshot | null, account: Account | undefined,
  lane: string, remember = true): TableStatus {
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
  if (approved && !direct && remember) rememberHistoryVault(lane, descriptor)
  const recoveryOnly = archivedPool || state.withdrawalsOnly || direct || isRecoveryOnlyVault(descriptor)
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

import type { arkade } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { fundedBeaconExposure, gameForBet, maxBeaconStake, MIN_STAKE } from './beacon-market'
import { matchesPoolActivity, PoolHeadChanged, readPoolActivity, readRetiredPoolActivity, type PoolActivityReport } from './pool-activity'
import { createPoolGameVault, readPoolSnapshot, type PoolGameDescriptor, type PoolGameSnapshot } from './pool-game-vault'
import { poolKeeperPriorityAt, poolRenewalSchedule, reportedPoolWatch, WATCH_REFRESH_MS, type PoolRenewalWatch } from './pool-protocol'

export interface PoolReadinessClaim {
  descriptor: PoolGameDescriptor
  snapshot: PoolGameSnapshot
  status: string
  admissionPause?: string
  rejectedBatch?: { txid: string; round: number }
  settlementIssue?: string
  settlementIssueAt?: number
  renewalWatch?: PoolRenewalWatch
}

type RejectionClaim = Pick<PoolReadinessClaim, 'rejectedBatch' | 'settlementIssue' | 'admissionPause'>

export function reportedProofRejection({ rejectedBatch, settlementIssue, admissionPause }: RejectionClaim) {
  const { txid, round } = rejectedBatch ?? {}
  const batch = typeof txid === 'string' && txid.length === 64 && /^[a-f0-9]{64}$/.test(txid) &&
    typeof round === 'number' && Number.isSafeInteger(round) && round > 0 && round <= 0xffffffff ? { txid, round } : undefined
  if (!batch && settlementIssue !== 'unsupported-proof' && admissionPause !== 'unsupported-proof') return
  return {
    ...(batch && { rejectedBatch: batch }),
    ...(settlementIssue === 'unsupported-proof' && { settlementIssue }),
    ...(admissionPause === 'unsupported-proof' && { admissionPause }),
  }
}

const picks = [2, 0, 88, 10, 208, 134] as const

export function defaultStakeLimits(equity: number, policy: Pick<PoolGameDescriptor, 'maxStakeBps' | 'minHouseEdgeBps'>) {
  return picks.map(code => ({
    game: gameForBet(code), code,
    maxStakeSats: maxBeaconStake(equity, policy.maxStakeBps, code, policy.minHouseEdgeBps),
  }))
}

function sameHead(claim: PoolGameSnapshot, actual: PoolGameSnapshot) {
  if (claim.outpoint.txid !== actual.outpoint.txid || claim.outpoint.vout !== actual.outpoint.vout) {
    throw new PoolHeadChanged('Indexed vault output changed')
  }
  const fields = ['phase', 'navSats', 'supply', 'valueSats', 'expiresAt', 'expiresAtHeight', 'admissionClosesAt',
    'rescueOpensAt', 'requiredLifetimeSeconds', 'recoveryMarginSeconds', 'readyForOperations', 'admittedAt'] as const
  return fields.every(field => claim[field] === actual[field]) && claim.batch?.round === actual.batch?.round &&
    claim.batch?.ticketsHex === actual.batch?.ticketsHex
}

function poolIdentity(contract: arkade.ArkadeContract, descriptor: PoolGameDescriptor) {
  const { minHouseEdgeBps, maxStakeBps, operatorFeeBps, beacon, controlAssetId, shareAssetId } = descriptor
  const terms = { minHouseEdgeBps, maxStakeBps, operatorFeeBps, depositFeeBps: beacon.depositFeeBps, withdrawalFeeBps: beacon.withdrawalFeeBps }
  const termsMatch = minHouseEdgeBps === 100 && maxStakeBps === 2000 && operatorFeeBps === 0 &&
    beacon.depositFeeBps === 50 && beacon.withdrawalFeeBps === 75
  return {
    controlAssetId, shareAssetId, script: hex.encode(contract.pkScript), bootstrapTxid: descriptor.bootstrapTxid,
    terms, checkedAdmission: beacon.admissionProof === 1, blockers: termsMatch ? [] : ['terms-differ'],
  }
}

export async function inspectRetiredPool(client: arkade.Arkade, descriptor: PoolGameDescriptor,
  receipt?: Parameters<typeof readRetiredPoolActivity>[2]) {
  const identity = poolIdentity(createPoolGameVault(client, descriptor), descriptor)
  return { ...identity, ...await readRetiredPoolActivity(client, descriptor, receipt) }
}

/** Verify the independent indexed position and history before grading public readiness claims. */
export async function inspectPoolReadiness(client: arkade.Arkade, state: PoolReadinessClaim, activity?: PoolActivityReport) {
  const { descriptor, snapshot } = state
  const contract = createPoolGameVault(client, descriptor)
  if (!client.indexer) throw new Error('Pool index required')
  const current = await readPoolSnapshot(contract, descriptor, client.indexer)
  if (!current) throw new Error('Missing indexed pool')
  if (activity && activity.head !== current.outpoint.txid) throw new PoolHeadChanged('Pool activity changed')
  if (!sameHead(snapshot, current)) throw new Error('Indexed state differs from public pool')
  const indexed = await readPoolActivity(client, descriptor, current, { requireCurrent: true })
  const { events, ...totals } = indexed
  const identity = poolIdentity(contract, descriptor)
  const watch = reportedPoolWatch(state, current)
  const renewal = poolRenewalSchedule(current)
  const { blockers } = identity
  if (!identity.checkedAdmission) blockers.unshift('unchecked-admission')
  if (descriptor.network === 'mutinynet' && descriptor.beacon.atomicLiquidity !== 1) blockers.push('non-atomic-liquidity')
  if (current.phase === 'funded') blockers.push('funded-batch')
  if (state.status !== 'ready' || state.admissionPause || state.settlementIssue || state.rejectedBatch) blockers.push('keeper-not-ready')
  if (!current.readyForOperations || !current.admissionClosesAt || current.admissionClosesAt <= Date.now()) blockers.push('short-lifetime')
  if (watch?.status !== 'registered') blockers.push('renewal-unconfirmed')
  if (!activity) blockers.push('activity-unavailable')
  else if (!matchesPoolActivity(indexed, activity)) blockers.push('activity-mismatch')
  const exposure = current.phase === 'funded' ? fundedBeaconExposure(descriptor, current) : undefined
  return {
    ...identity,
    phase: current.phase, outpoint: current.outpoint, equitySats: current.navSats, totalSats: current.valueSats,
    ...totals, eventCountShown: events.length, renewal, reportedWatch: watch,
    keeperPriorityAt: renewal.kind === 'time' && watch?.status !== 'keeper-only' ? poolKeeperPriorityAt(renewal) : undefined,
    reportedStatus: state.status, admissionPause: state.admissionPause,
    rejectedBatch: state.rejectedBatch, settlementIssue: state.settlementIssue, settlementIssueAt: state.settlementIssueAt,
    round: current.batch?.round, exposure, admissionClosesAt: current.admissionClosesAt,
    limitsIfIdle: defaultStakeLimits(Number(current.navSats), descriptor), blockers,
  }
}

export type IndexedPool = Awaited<ReturnType<typeof inspectPoolReadiness>>
export type PoolInspection = { id: string; reportedProofRejection?: RejectionClaim } &
  ({ indexed: IndexedPool } | { retired: Awaited<ReturnType<typeof inspectRetiredPool>> } | { failure: string })

export function summarizePoolReadiness(inspections: PoolInspection[], now = Date.now(), activations?: Readonly<Record<string, string>>) {
  const ids = new Set<string>()
  const owners = new Map<string, Set<string>>()
  for (const row of inspections) {
    if (ids.has(row.id)) throw new Error('Duplicate pool ID')
    ids.add(row.id)
    if ('failure' in row) continue
    const pool = 'indexed' in row ? row.indexed : row.retired
    const point = 'outpoint' in pool ? pool.outpoint.txid : pool.lastIdleTxid
    for (const identity of [pool.controlAssetId, pool.shareAssetId, pool.script, pool.bootstrapTxid, point]) {
      const key = identity.toLowerCase()
      const seen = owners.get(key) ?? new Set<string>()
      seen.add(row.id)
      owners.set(key, seen)
    }
  }
  const repeated = new Set([...owners.values()].filter(set => set.size > 1).flatMap(set => [...set]))
  const pools = inspections.map(row => {
    if ('failure' in row) return row
    const identity = 'indexed' in row ? row.indexed : row.retired
    const blockers = new Set(identity.blockers)
    if (activations && (!Object.hasOwn(activations, row.id) || activations[row.id] !== identity.bootstrapTxid)) {
      blockers.add('unapproved-activation')
    }
    if (row.reportedProofRejection) blockers.add('keeper-not-ready')
    if (repeated.has(row.id)) blockers.add('shared-vault')
    if ('retired' in row) return { ...row, retired: { ...row.retired, blockers: [...blockers] } }
    const pool = row.indexed
    if (!pool.admissionClosesAt || pool.admissionClosesAt <= now) blockers.add('short-lifetime')
    if (pool.reportedWatch?.status !== 'registered' || !pool.reportedWatch.checkedAt ||
        now - pool.reportedWatch.checkedAt >= WATCH_REFRESH_MS) blockers.add('renewal-unconfirmed')
    if (!pool.limitsIfIdle.some(limit => limit.maxStakeSats >= MIN_STAKE)) blockers.add('insufficient-equity')
    return { ...row, indexed: { ...pool, blockers: [...blockers] } }
  })
  const available = pools.flatMap(row => 'indexed' in row && !row.indexed.blockers.length ? [row] : [])
  const coverage = picks.map(code => ({
    game: gameForBet(code), code, minimumSats: MIN_STAKE,
    pools: available.filter(row => row.indexed.limitsIfIdle.some(item => item.code === code && item.maxStakeSats >= MIN_STAKE)).map(row => row.id),
  }))
  return {
    pools, coverage, checkedIdle: available.map(row => row.id),
    reportingProofRejection: inspections.filter(row => row.reportedProofRejection ||
      ('indexed' in row && reportedProofRejection(row.indexed))).map(row => row.id),
  }
}

import type { arkade } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { fundedBeaconExposure, gameForBet, maxBeaconStake, MIN_STAKE } from './beacon-market'
import { matchesPoolActivity, PoolHeadChanged, readPoolActivity, type PoolActivityReport } from './pool-activity'
import { createPoolGameVault, readPoolSnapshot, type PoolGameDescriptor, type PoolGameSnapshot } from './pool-game-vault'
import { poolRenewalSchedule, reportedPoolWatch, WATCH_REFRESH_MS, type PoolRenewalWatch } from './pool-protocol'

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
  const { minHouseEdgeBps, maxStakeBps, operatorFeeBps, beacon, controlAssetId, shareAssetId } = descriptor
  const terms = { minHouseEdgeBps, maxStakeBps, operatorFeeBps, depositFeeBps: beacon.depositFeeBps, withdrawalFeeBps: beacon.withdrawalFeeBps }
  const watch = reportedPoolWatch(state, current)
  const renewal = poolRenewalSchedule(current)
  const blockers: string[] = []
  if (beacon.admissionProof !== 1) blockers.push('unchecked-admission')
  if (minHouseEdgeBps !== 100 || maxStakeBps !== 2000 || operatorFeeBps !== 0 ||
      beacon.depositFeeBps !== 50 || beacon.withdrawalFeeBps !== 75) blockers.push('terms-differ')
  if (current.phase === 'funded') blockers.push('funded-batch')
  if (state.status !== 'ready' || state.admissionPause || state.settlementIssue || state.rejectedBatch) blockers.push('keeper-not-ready')
  if (!current.readyForOperations || !current.admissionClosesAt || current.admissionClosesAt <= Date.now()) blockers.push('short-lifetime')
  if (watch?.status !== 'registered') blockers.push('renewal-unconfirmed')
  if (!activity) blockers.push('activity-unavailable')
  else if (!matchesPoolActivity(indexed, activity)) blockers.push('activity-mismatch')
  const exposure = current.phase === 'funded' ? fundedBeaconExposure(descriptor, current) : undefined
  return {
    controlAssetId, shareAssetId, script: hex.encode(contract.pkScript), bootstrapTxid: descriptor.bootstrapTxid,
    terms, checkedAdmission: beacon.admissionProof === 1,
    phase: current.phase, outpoint: current.outpoint, equitySats: current.navSats, totalSats: current.valueSats,
    ...totals, eventCountShown: events.length, renewal, reportedWatch: watch,
    reportedStatus: state.status, admissionPause: state.admissionPause,
    rejectedBatch: state.rejectedBatch, settlementIssue: state.settlementIssue, settlementIssueAt: state.settlementIssueAt,
    round: current.batch?.round, exposure, admissionClosesAt: current.admissionClosesAt,
    limitsIfIdle: defaultStakeLimits(Number(current.navSats), descriptor), blockers,
  }
}

export type IndexedPool = Awaited<ReturnType<typeof inspectPoolReadiness>>
export type PoolInspection = { id: string; indexed: IndexedPool } | { id: string; failure: string }

export function summarizePoolReadiness(inspections: PoolInspection[], now = Date.now()) {
  const ids = new Set<string>()
  const owners = new Map<string, Set<string>>()
  const indexed = inspections.filter((row): row is { id: string; indexed: IndexedPool } => 'indexed' in row)
  for (const row of inspections) {
    if (ids.has(row.id)) throw new Error('Duplicate pool ID')
    ids.add(row.id)
    if (!('indexed' in row)) continue
    const pool = row.indexed
    for (const identity of [pool.controlAssetId, pool.shareAssetId, pool.script, pool.bootstrapTxid, pool.outpoint.txid]) {
      const key = identity.toLowerCase()
      const seen = owners.get(key) ?? new Set<string>()
      seen.add(row.id)
      owners.set(key, seen)
    }
  }
  const repeated = new Set([...owners.values()].filter(set => set.size > 1).flatMap(set => [...set]))
  const pools = inspections.map(row => {
    if (!('indexed' in row)) return row
    const pool = row.indexed
    const blockers = new Set(pool.blockers)
    if (repeated.has(row.id)) blockers.add('shared-vault')
    if (!pool.admissionClosesAt || pool.admissionClosesAt <= now) blockers.add('short-lifetime')
    if (pool.reportedWatch?.status !== 'registered' || !pool.reportedWatch.checkedAt ||
        now - pool.reportedWatch.checkedAt >= WATCH_REFRESH_MS) blockers.add('renewal-unconfirmed')
    if (!pool.limitsIfIdle.some(limit => limit.maxStakeSats >= MIN_STAKE)) blockers.add('insufficient-equity')
    return { id: row.id, indexed: { ...pool, blockers: [...blockers] } }
  })
  const available = pools.flatMap(row => 'indexed' in row && !row.indexed.blockers.length ? [row] : [])
  const coverage = picks.map(code => ({
    game: gameForBet(code), code, minimumSats: MIN_STAKE,
    pools: available.filter(row => row.indexed.limitsIfIdle.some(item => item.code === code && item.maxStakeSats >= MIN_STAKE)).map(row => row.id),
  }))
  return {
    pools, coverage, checkedIdle: available.map(row => row.id),
    reportingProofRejection: indexed.filter(({ indexed: p }) =>
      p.rejectedBatch || p.settlementIssue === 'unsupported-proof' || p.admissionPause === 'unsupported-proof').map(row => row.id),
  }
}

import { renewalSchedule, type RenewalSchedule } from '@arkade-os/spellbook/renewal'
import { validateTokenVaultFees, type TokenVaultFees } from './token-vault'
import type { PoolGameDescriptor } from './pool-game-vault'

export const POOL_RESERVE_SATS = 330n
export const POOL_SHARE_UNITS_PER_SAT = 1_000_000n

export const WATCH_REFRESH_MS = 600_000

export interface PoolRenewalWatch {
  version: 1
  txid: string
  vout: number
  phase: 'idle' | 'funded'
  status: 'keeper-only' | 'checking' | 'registered' | 'retrying' | 'stale'
  checkedAt?: number
}

type WatchTarget = { outpoint: { txid: string; vout: number }; phase: PoolRenewalWatch['phase'] }

export function canReplayRejectedBatch(snapshot: WatchTarget & { batch?: { round: number } },
  failed: { txid: string; round: number }, descriptor?: PoolGameDescriptor) {
  const validId = (id: string) => typeof id === 'string' && id.length === 64 && /^[a-f0-9]{64}$/.test(id)
  // A keeper can merge or reopen a settled game before the next recovery poll.
  if (snapshot.outpoint.vout !== 0) {
    if (descriptor?.beacon.elasticDirect !== 1) return false
    try {
      if (isElasticBank(descriptor)) return false
      const { vout } = snapshot.outpoint
      if (vout === 1) {
        if (snapshot.phase !== 'idle') return false
      } else if (descriptor.beacon.partialFill !== 1 || ![2, 3, 4, 5].includes(vout) ||
          elasticDescriptors(descriptor)[vout - 1]?.controlAssetId !== descriptor.controlAssetId) return false
    } catch { return false }
  }
  if (!validId(snapshot.outpoint.txid) || !validId(failed.txid) ||
      snapshot.outpoint.txid === failed.txid || !Number.isSafeInteger(failed.round) ||
      failed.round < 1 || failed.round > 0xffffffff) return false
  if (snapshot.phase === 'idle') return true
  const round = snapshot.batch?.round
  return snapshot.phase === 'funded' && round !== undefined && Number.isSafeInteger(round) &&
    round > failed.round && round <= 0xffffffff
}

export function reportedPoolWatch(state: { descriptor?: PoolGameDescriptor; renewalWatch?: PoolRenewalWatch; snapshot: WatchTarget | null },
  snapshot: WatchTarget, now = Date.now()): Pick<PoolRenewalWatch, 'status' | 'checkedAt'> | undefined {
  const watch = state.renewalWatch
  if (watch?.version !== 1 || watch.txid !== snapshot.outpoint.txid || watch.vout !== snapshot.outpoint.vout ||
      (watch.vout !== 0 && !(state.descriptor?.beacon.elasticDirect === 1 && [1, 2, 3, 4, 5].includes(watch.vout))) ||
      watch.phase !== snapshot.phase || state.snapshot?.outpoint?.txid !== watch.txid ||
      state.snapshot.outpoint.vout !== watch.vout || state.snapshot.phase !== watch.phase) return
  const { status, checkedAt } = watch
  if (status === 'keeper-only' || status === 'checking') return { status }
  if (status === 'retrying' && checkedAt === undefined) return { status }
  if (status !== 'registered' && status !== 'retrying' && status !== 'stale') return
  if (!checkedAt || !Number.isSafeInteger(checkedAt) || checkedAt < 1 || checkedAt > now + 60_000) return
  return { status: status === 'registered' && now - checkedAt >= WATCH_REFRESH_MS ? 'stale' : status, checkedAt }
}

export function poolRenewalLead(recoveryMarginSeconds: number) {
  if (!Number.isSafeInteger(recoveryMarginSeconds) || recoveryMarginSeconds < 2400 || recoveryMarginSeconds > 33553920) {
    throw new RangeError('Invalid pool recovery margin')
  }
  return Math.max(7200, recoveryMarginSeconds + 4800)
}

export function poolRenewalSchedule(head: {
  expiresAt: number | null; expiresAtHeight: number | null; recoveryMarginSeconds: number
}): RenewalSchedule {
  return renewalSchedule({
    expiresAt: head.expiresAt, expiresAtHeight: head.expiresAtHeight,
    beforeExpirySeconds: poolRenewalLead(head.recoveryMarginSeconds), fallbackDelaySeconds: 600,
  })
}

/** End of the extra Executor handoff window for an unchanged, independently rechecked vault. */
export function poolKeeperPriorityAt(schedule: Extract<RenewalSchedule, { kind: 'time' }>) {
  return schedule.fallbackAt + (schedule.fallbackAt - schedule.opensAt)
}

export interface BeaconVaultPolicy extends TokenVaultFees {
  games: 2
  admissionProof?: 1
  atomicLiquidity?: 1
  directAdmission?: 1
  pairedDirect?: 1
  fastSettlement?: 1
  elasticDirect?: 1
  partialFill?: 1
  drand?: 'evmnet'
}

export function elasticDescriptors(descriptor: PoolGameDescriptor):
  [PoolGameDescriptor, PoolGameDescriptor, PoolGameDescriptor, PoolGameDescriptor, PoolGameDescriptor] {
  const genesis = descriptor.shareAssetId.slice(0, 64)
  if (descriptor.beacon.elasticDirect !== 1 || descriptor.beacon.fastSettlement !== 1 ||
      descriptor.beacon.pairedDirect !== 1 || descriptor.beacon.directAdmission !== 1 ||
      !/^[0-9a-f]{64}$/.test(genesis) || descriptor.shareAssetId !== genesis + '0100' ||
      !['0000', '0200', '0300', '0400', '0500'].some(id => descriptor.controlAssetId === genesis + id)) {
    throw new Error('Invalid elastic vault identities')
  }
  const slot = (group: number) => ({ ...descriptor, controlAssetId: genesis + '0' + group + '00' })
  return [slot(0), slot(2), slot(3), slot(4), slot(5)]
}

export function isElasticBank(descriptor: PoolGameDescriptor) {
  return descriptor.beacon.elasticDirect === 1 && descriptor.controlAssetId === elasticDescriptors(descriptor)[0].controlAssetId
}

export function isElasticGame(descriptor: PoolGameDescriptor) {
  return descriptor.beacon.elasticDirect === 1 && !isElasticBank(descriptor)
}

type VaultPolicy = { network: string; beacon: BeaconVaultPolicy }

export function isRecoveryOnlyVault(descriptor: VaultPolicy, ...networks: (string | undefined)[]): boolean {
  return descriptor.beacon.admissionProof !== 1 && (descriptor.network === 'mutinynet' || networks.includes('mutinynet'))
}

export function assertVaultFundingAllowed(descriptor: VaultPolicy, ...networks: (string | undefined)[]): void {
  if (isRecoveryOnlyVault(descriptor, ...networks)) throw new Error('This vault is for recovery only. New wagers and deposits are paused.')
}

export function validateBeaconVaultPolicy(policy: BeaconVaultPolicy): BeaconVaultPolicy {
  if (policy?.games !== 2) throw new Error('Unsupported Beacon games version')
  if (policy.admissionProof !== undefined && policy.admissionProof !== 1) throw new Error('Unsupported admission proof')
  if (policy.atomicLiquidity !== undefined && (policy.atomicLiquidity !== 1 || policy.admissionProof !== 1)) {
    throw new Error('Atomic liquidity requires checked admission')
  }
  if (policy.drand !== undefined && (policy.drand !== 'evmnet' || policy.atomicLiquidity !== 1)) {
    throw new Error('Unsupported drand chain or vault program')
  }
  // The four flags form one immutable descriptor for the deployed Elastic contracts.
  const flags = [policy.elasticDirect, policy.fastSettlement, policy.pairedDirect, policy.directAdmission]
  if (flags.some(flag => flag !== undefined) && (flags.some(flag => flag !== 1) || policy.drand !== 'evmnet')) {
    throw new Error('Unsupported vault policy. Atomic admission requires an Elastic evmnet vault')
  }
  if (policy.partialFill !== undefined && (policy.partialFill !== 1 || policy.elasticDirect !== 1)) {
    throw new Error('Partial fills require an Elastic vault')
  }
  return { ...validateTokenVaultFees(policy), games: 2,
    ...(policy.partialFill === 1 ? { partialFill: 1 } as const : {}),
    ...(policy.elasticDirect === 1 ? { elasticDirect: 1, fastSettlement: 1, pairedDirect: 1, directAdmission: 1 } as const : {}),
    ...(policy.drand === 'evmnet' ? { drand: 'evmnet' as const } : {}),
    ...(policy.admissionProof === 1 ? { admissionProof: 1 as const } : {}),
    ...(policy.atomicLiquidity === 1 ? { atomicLiquidity: 1 as const } : {}) }
}

export interface PoolBootstrapRequest {
  quicknetCheck?: string
  name: string
  initialNavSats: string
  operatorFeeBps?: 0
  minHouseEdgeBps?: number
  maxStakeBps?: number
  beacon: BeaconVaultPolicy
}

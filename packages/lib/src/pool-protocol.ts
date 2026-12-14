import { renewalSchedule, type RenewalSchedule } from '@arkade-os/spellbook/renewal'
import { validateTokenVaultFees, type TokenVaultFees } from './token-vault'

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
  failed: { txid: string; round: number }) {
  const validId = (id: string) => typeof id === 'string' && id.length === 64 && /^[a-f0-9]{64}$/.test(id)
  if (snapshot.outpoint.vout !== 0 || !validId(snapshot.outpoint.txid) || !validId(failed.txid) ||
      snapshot.outpoint.txid === failed.txid || !Number.isSafeInteger(failed.round) ||
      failed.round < 1 || failed.round > 0xffffffff) return false
  if (snapshot.phase === 'idle') return true
  const round = snapshot.batch?.round
  return snapshot.phase === 'funded' && round !== undefined && Number.isSafeInteger(round) &&
    round > failed.round && round <= 0xffffffff
}

export function reportedPoolWatch(state: { renewalWatch?: PoolRenewalWatch; snapshot: WatchTarget | null },
  snapshot: WatchTarget, now = Date.now()): Pick<PoolRenewalWatch, 'status' | 'checkedAt'> | undefined {
  const watch = state.renewalWatch
  if (watch?.version !== 1 || watch.txid !== snapshot.outpoint.txid || watch.vout !== 0 || snapshot.outpoint.vout !== 0 ||
      watch.phase !== snapshot.phase || state.snapshot?.outpoint?.txid !== watch.txid ||
      state.snapshot.outpoint.vout !== 0 || state.snapshot.phase !== watch.phase) return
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
  drand?: 'evmnet'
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
  if (policy.directAdmission !== undefined && (policy.directAdmission !== 1 || policy.drand !== 'evmnet')) {
    throw new Error('Direct admission requires the evmnet vault')
  }
  return { ...validateTokenVaultFees(policy), games: 2,
    ...(policy.directAdmission === 1 ? { directAdmission: 1 as const } : {}),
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

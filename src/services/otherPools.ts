import { shallowReactive, watch, type InjectionKey, type Ref } from 'vue'
import { canReplayRejectedBatch } from 'arkade-coinflip/dist/pool-protocol.js'
import { maxBeaconStake } from 'arkade-coinflip/beacon-market'
import { tableWagerEquity } from './arcadeOdds'
import { poolId, validPool } from './arcadeLane'
import { acceptsDeployment } from './mutinynet'
import { elasticHead } from './elasticPool'
import type { TableStatus } from './beaconMarket'
import {
  requestAdmissionRecoveryCheck, requestBatchRecoveryCheck, requestCheckedAdmissionCheck, requestRetiredBatchRecoveryCheck,
  type PoolCheckResult, type RejectedBatch,
} from './poolCheck'

export type OtherPools = Record<string, TableStatus>
export const otherPoolsKey: InjectionKey<OtherPools> = Symbol('Other pools')

type WagerPick = { code: number; stake?: number }
type Vault = NonNullable<TableStatus['receiptVault']>
type Refusal = {
  operator: string
  batch?: RejectedBatch
  batchIdentity?: string
  batchVerified?: boolean
  verifiedBatch?: { identity: string; round: number; txids: ReadonlySet<string> }
  admission?: { identity: string; rejectedAt?: number; verified?: boolean }
  unbound?: boolean
  retryAt: number
  autoRetryAt?: number
  checking?: { head: string; marker?: string | number; cancel?: () => void }
}
const refusedOperators = new WeakMap<OtherPools, Map<string, Refusal>>()
const RECOVERY_RETRY_MS = 30_000
const txidPattern = /^[a-f0-9]{64}$/

function operatorOrigin(value: string) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin
  } catch { /* Invalid operator endpoint. */ }
}

function rejectedProof(table?: TableStatus) {
  return !!table?.rejectedBatch || table?.draw?.issue === 'unsupported-proof' || table?.admissionPause === 'unsupported-proof'
}

function operatorKey(vault?: Vault) {
  const origin = vault && operatorOrigin(vault.operatorUrl)
  return vault?.network && origin ? JSON.stringify([vault.network, origin]) : undefined
}

function vaultKey(vault?: Vault) {
  const operator = operatorKey(vault)
  return operator && vault?.controlAssetId ? JSON.stringify([operator, vault.controlAssetId]) : undefined
}

function refusals(pools: OtherPools) {
  let refused = refusedOperators.get(pools)
  if (!refused) {
    refused = shallowReactive(new Map<string, Refusal>())
    refusedOperators.set(pools, refused)
  }
  return refused
}

function cancelRecovery(refusal: Refusal) {
  const checking = refusal.checking
  refusal.checking = undefined
  checking?.cancel?.()
}

function unresolved(refusal: Refusal) {
  return refusal.unbound || (refusal.batch && !refusal.batchVerified) ||
    (refusal.admission && !refusal.admission.verified)
}

function poolObservation(table: TableStatus) {
  const { receiptVault, poolEvidence } = table
  if (!receiptVault) return
  const operator = operatorKey(receiptVault)
  const key = vaultKey(receiptVault)
  if (!key || !operator) return
  const identity = JSON.stringify([receiptVault.operatorUrl, receiptVault.bootstrapTxid, receiptVault.shareAssetId])
  const evidence = poolEvidence && vaultKey(poolEvidence.descriptor) === key &&
    poolEvidence.descriptor.operatorUrl === receiptVault.operatorUrl &&
    poolEvidence.descriptor.bootstrapTxid === receiptVault.bootstrapTxid &&
    poolEvidence.descriptor.shareAssetId === receiptVault.shareAssetId ? poolEvidence : undefined
  const snapshot = evidence?.snapshot
  const head = snapshot && (snapshot.outpoint.vout === 0 ||
    (snapshot.outpoint.vout === 1 && evidence && elasticHead(evidence.descriptor, snapshot))) &&
    txidPattern.test(snapshot.outpoint.txid) ? snapshot.outpoint.txid : undefined
  const round = table.draw?.round
  const observed = head && snapshot?.phase === 'funded' && round !== undefined && round === snapshot.batch?.round &&
    table.draw?.issue === 'unsupported-proof' && Number.isSafeInteger(round) && round > 0 && round <= 0xffffffff
    ? { txid: head, round } : undefined
  return { receiptVault, operator, key, identity, evidence, snapshot, head, batch: table.rejectedBatch ?? observed }
}

function verifiedBatchAlias(record: Refusal | undefined, identity: string, batch?: RejectedBatch) {
  const verified = record?.verifiedBatch
  return !!batch && verified?.identity === identity && verified.round === batch.round && verified.txids.has(batch.txid)
}

export function observePoolOperator(pools: OtherPools, table: TableStatus) {
  const observation = poolObservation(table)
  if (!observation) return
  const { receiptVault, operator, key, identity, evidence, snapshot, head, batch: reportedBatch } = observation
  const records = refusals(pools)
  const prior = records.get(key)
  if (rejectedProof(table)) {
    const batch = reportedBatch
    if (batch) {
      if (verifiedBatchAlias(prior, identity, batch)) return
      if (prior?.batch && batch.round < prior.batch.round) return
      if (prior?.checking?.head === 'retired' && prior.batchIdentity === identity &&
          prior.batch?.txid === batch.txid && prior.batch.round === batch.round) return
      if (prior) cancelRecovery(prior)
      if (!prior?.batch || prior.batchVerified || batch.round > prior.batch.round) {
        records.set(key, { ...prior, operator, batch, batchIdentity: identity, batchVerified: false, unbound: false, retryAt: 0 })
      }
    } else {
      const rejectedAt = table.admissionRejectedAt
      const isAdmission = table.admissionPause === 'unsupported-proof' && (rejectedAt !== undefined || snapshot?.phase === 'idle')
      const old = prior?.admission
      if (isAdmission && rejectedAt !== undefined && old?.rejectedAt !== undefined &&
          (rejectedAt < old.rejectedAt ||
            (old.verified && rejectedAt === old.rejectedAt))) return
      if (prior) cancelRecovery(prior)
      if (isAdmission) {
        records.set(key, { ...prior, operator, admission: { identity, rejectedAt }, unbound: false, retryAt: prior?.retryAt ?? 0 })
      } else if (!prior || !unresolved(prior)) {
        records.set(key, { ...prior, operator, unbound: true, retryAt: 0 })
      }
    }
    return
  }

  if (!prior || !unresolved(prior)) return
  const batch = !prior.batchVerified && prior.batch ? prior.batch : undefined
  const recoveryCutoff = !batch && prior.admission?.identity === identity && !prior.admission.verified &&
    receiptVault.beacon.admissionProof === 1 && evidence?.descriptor.beacon.admissionProof === 1 &&
    table.available && !table.admissionPause ? prior.admission.rejectedAt : undefined
  const recovery = recoveryCutoff !== undefined && table.admissionRecovery &&
    table.admissionRecovery.rejectedAt >= recoveryCutoff ? table.admissionRecovery : undefined
  const automatic = table.admissionRecoveryReady && !recovery ? recoveryCutoff : undefined
  const marker = recovery ? JSON.stringify(recovery) : automatic
  const retryAt = automatic === undefined ? prior.retryAt : prior.autoRetryAt ?? 0
  const retired = !!batch && prior.batchIdentity === identity && table.missingSnapshot === 'indexing' &&
    !table.poolEvidence && !table.poolHead && !table.available
  const current = evidence && snapshot && (batch ? canReplayRejectedBatch(snapshot, batch, evidence.descriptor) :
    snapshot.phase === 'idle' && (recovery || automatic !== undefined))
  const checkHead = retired ? 'retired' : head
  if (prior.checking && (prior.checking.head !== checkHead || prior.checking.marker !== marker)) cancelRecovery(prior)
  if (!checkHead || (!retired && !current) || prior.checking || Date.now() < retryAt) return

  const checking: NonNullable<Refusal['checking']> = { head: checkHead, marker }
  prior.checking = checking
  if (automatic === undefined) prior.retryAt = Date.now() + RECOVERY_RETRY_MS
  else prior.autoRetryAt = Date.now() + RECOVERY_RETRY_MS
  const done = (result: PoolCheckResult, aliases?: string[]) => {
    if (records.get(key) !== prior || prior.checking !== checking) return
    prior.checking = undefined
    if (result !== 'verified' || retired && batch && !aliases?.includes(batch.txid)) return
    if (batch) {
      const known = prior.verifiedBatch
      const txids = new Set(known?.identity === identity && known.round === batch.round ? known.txids : undefined)
      for (const txid of aliases ?? [batch.txid]) txids.add(txid)
      const verifiedBatch = { identity, round: batch.round, txids }
      records.set(key, { ...prior, batchVerified: true, verifiedBatch, retryAt: 0 })
    } else {
      records.set(key, { ...prior, admission: { identity, rejectedAt: recovery?.rejectedAt ?? automatic, verified: true }, retryAt: 0 })
    }
  }
  if (retired && batch) checking.cancel = requestRetiredBatchRecoveryCheck(receiptVault, batch, done)
  else if (evidence) {
    if (batch) checking.cancel = requestBatchRecoveryCheck(evidence, batch, done)
    else if (recovery) checking.cancel = requestAdmissionRecoveryCheck(evidence, recovery, done)
    else if (automatic !== undefined) checking.cancel = requestCheckedAdmissionCheck(evidence, automatic, done)
  }
}

export function operatorRefused(pools: OtherPools, table?: TableStatus) {
  const operator = operatorKey(table?.receiptVault)
  if (!operator) return false
  for (const record of refusals(pools).values()) {
    if (record.operator === operator && unresolved(record)) return true
  }
  return false
}

function suitablePool(pools: OtherPools, source: TableStatus | undefined, pick: WagerPick | undefined,
  refusedOperator?: string) {
  const vault = source?.receiptVault
  if (vault && !operatorOrigin(vault.operatorUrl)) return
  for (const [id, table] of Object.entries(pools)) {
    const other = table.receiptVault
    if (!validPool(id) || id === poolId || !other || !acceptsDeployment(other, id) ||
        !table.available || table.busy || table.settlementDelayed || table.admissionPause ||
        !table.maxStakeBps || !other.network || !other.controlAssetId || !other.shareAssetId ||
        other.controlAssetId === other.shareAssetId || other.beacon?.games !== 2 || other.beacon.admissionProof !== 1 ||
        rejectedProof(table)) continue
    if (!Number.isInteger(table.edgeBps) || table.edgeBps < 0 || table.edgeBps > 1000) continue
    const operator = operatorKey(other)
    if (!operator || operator === refusedOperator || operatorRefused(pools, table)) continue
    if (vault) {
      if (other.network !== vault.network || table.edgeBps !== source?.edgeBps) continue
      const assets = [vault.controlAssetId, vault.shareAssetId]
      if (assets.includes(other.controlAssetId) || assets.includes(other.shareAssetId)) continue
    }
    if (!pick) return { id, limit: table.maxStakeSats }
    const limit = maxBeaconStake(tableWagerEquity(table, pick.code), table.maxStakeBps, pick.code, table.edgeBps)
    const stake = pick.stake ?? table.minStakeSats
    if (stake >= table.minStakeSats && stake <= limit) return { id, limit }
  }
}

export function openPoolFor(pools: OtherPools, current: TableStatus, code: number, stake: number | undefined) {
  if (!(current.settlementDelayed || current.admissionPause) || !stake) return
  const observation = poolObservation(current)
  if (!observation) return
  const { operator, key, identity, batch } = observation
  const refused = rejectedProof(current) && !verifiedBatchAlias(refusals(pools).get(key), identity, batch)
  return suitablePool(pools, current, { code, stake }, refused ? operator : undefined)
}

export function canReviewRecovery(table: TableStatus | undefined, offline: boolean, initialized: boolean, connected: boolean) {
  if (table?.pending || table?.liquidityPending || initialized && !connected) return false
  if (offline || table?.missingSnapshot === 'offline') return !initialized && !connected && poolId === 'primary'
  return !!table?.receiptVault && (table.missingSnapshot === 'indexing' || table.admissionPause === 'recovery-only')
}

export function usePoolReview(pools: OtherPools, status: Readonly<Ref<TableStatus | undefined>>) {
  let source: TableStatus | undefined
  watch(status, current => {
    if (!current?.receiptVault) return
    source = current
    observePoolOperator(pools, current)
  }, { immediate: true, flush: 'sync' })
  return (pick?: WagerPick) => suitablePool(pools, source, pick)
}

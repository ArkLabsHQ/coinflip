import { shallowReactive, watch, type InjectionKey, type Ref } from 'vue'
import { maxBeaconStake } from 'arkade-coinflip/beacon-market'
import { poolId, validPool } from './arcadeLane'
import { acceptsDeployment } from './mutinynet'
import type { TableStatus } from './beaconMarket'
import { requestBatchRecoveryCheck, type RejectedBatch } from './poolCheck'

export type OtherPools = Record<string, TableStatus>
export const otherPoolsKey: InjectionKey<OtherPools> = Symbol('Other pools')

type WagerPick = { code: number; stake?: number }
type Vault = NonNullable<TableStatus['receiptVault']>
type Refusal = {
  operator: string
  batch?: RejectedBatch
  verified?: boolean
  retryAt: number
  checking?: { head: string; cancel?: () => void }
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

export function observePoolOperator(pools: OtherPools, table: TableStatus) {
  const { receiptVault, poolEvidence } = table
  const operator = operatorKey(receiptVault)
  const key = vaultKey(receiptVault)
  if (!key || !operator) return
  const records = refusals(pools)
  const prior = records.get(key)
  const evidence = vaultKey(poolEvidence?.descriptor) === key ? poolEvidence : undefined
  const snapshot = evidence?.snapshot
  const head = snapshot?.outpoint.vout === 0 && txidPattern.test(snapshot.outpoint.txid) ? snapshot.outpoint.txid : undefined

  if (rejectedProof(table)) {
    const round = table.draw?.round
    const observed = head && snapshot?.phase === 'funded' && round !== undefined && round === snapshot.batch?.round &&
      table.draw?.issue === 'unsupported-proof' && Number.isSafeInteger(round) && round > 0 && round <= 0xffffffff
      ? { txid: head, round } : undefined
    const batch = table.rejectedBatch ?? observed
    if (prior?.batch && batch && (batch.round < prior.batch.round ||
        (prior.verified && batch.round === prior.batch.round && batch.txid === prior.batch.txid))) return
    if (prior) cancelRecovery(prior)
    const idleHold = !batch && snapshot?.phase === 'idle' && table.admissionPause === 'unsupported-proof'
    if (!prior || prior.verified || idleHold || (batch && (!prior.batch || batch.round > prior.batch.round))) {
      records.set(key, { operator, batch, retryAt: 0 })
    }
    return
  }

  if (!prior?.batch || prior.verified) return
  if (prior.checking && prior.checking.head !== head) cancelRecovery(prior)
  if (!evidence || snapshot?.phase !== 'idle' || !head || head === prior.batch.txid ||
      prior.checking || Date.now() < prior.retryAt) return

  const checking: NonNullable<Refusal['checking']> = { head }
  prior.checking = checking
  prior.retryAt = Date.now() + RECOVERY_RETRY_MS
  checking.cancel = requestBatchRecoveryCheck(evidence, prior.batch, result => {
    if (records.get(key) !== prior || prior.checking !== checking) return
    prior.checking = undefined
    if (result === 'verified') records.set(key, { ...prior, verified: true })
  })
}

export function operatorRefused(pools: OtherPools, table?: TableStatus) {
  const operator = operatorKey(table?.receiptVault)
  if (!operator) return false
  for (const record of refusals(pools).values()) {
    if (record.operator === operator && !record.verified) return true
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
    const limit = maxBeaconStake(table.navSats, table.maxStakeBps, pick.code, table.edgeBps)
    const stake = pick.stake ?? table.minStakeSats
    if (stake >= table.minStakeSats && stake <= limit) return { id, limit }
  }
}

export function openPoolFor(pools: OtherPools, current: TableStatus, code: number, stake: number | undefined) {
  const vault = current.receiptVault
  if (!vault || !(current.settlementDelayed || current.admissionPause) || !stake) return
  return suitablePool(pools, current, { code, stake }, rejectedProof(current) ? operatorKey(vault) : undefined)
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

import { reactive, watch, type InjectionKey, type Ref } from 'vue'
import { maxBeaconStake } from 'arkade-coinflip/beacon-market'
import { poolId, validPool } from './arcadeLane'
import type { TableStatus } from './beaconMarket'

export type OtherPools = Record<string, TableStatus>
export const otherPoolsKey: InjectionKey<OtherPools> = Symbol('Other pools')

type WagerPick = { code: number; stake?: number }
const refusedOperators = new WeakMap<OtherPools, Set<string>>()

function operatorOrigin(value: string) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin
  } catch { /* Invalid operator endpoint. */ }
}

function rejectedProof(table?: TableStatus) {
  return table?.draw?.issue === 'unsupported-proof' || table?.admissionPause === 'unsupported-proof'
}

function refusals(pools: OtherPools) {
  let refused = refusedOperators.get(pools)
  if (!refused) {
    refused = reactive(new Set<string>())
    refusedOperators.set(pools, refused)
  }
  return refused
}

export function observePoolOperator(pools: OtherPools, table: TableStatus) {
  if (!rejectedProof(table) || !table.receiptVault) return
  const origin = operatorOrigin(table.receiptVault.operatorUrl)
  if (origin) refusals(pools).add(origin)
}

export function operatorRefused(pools: OtherPools, table?: TableStatus) {
  const origin = table?.receiptVault && operatorOrigin(table.receiptVault.operatorUrl)
  return origin && refusals(pools).has(origin)
}

function suitablePool(pools: OtherPools, source: TableStatus | undefined, refused: ReadonlySet<string>,
  pick: WagerPick | undefined, checked: boolean) {
  const vault = source?.receiptVault
  if (vault && !operatorOrigin(vault.operatorUrl)) return
  for (const [id, table] of Object.entries(pools)) {
    const other = table.receiptVault
    if (!validPool(id) || id === poolId || !other || !table.available || table.busy || table.settlementDelayed || table.admissionPause ||
        !table.maxStakeBps || !other.network || !other.controlAssetId || !other.shareAssetId ||
        other.controlAssetId === other.shareAssetId || (checked && (other.beacon?.games !== 2 || other.beacon.admissionProof !== 1))) continue
    if (!Number.isInteger(table.edgeBps) || table.edgeBps < 0 || table.edgeBps > 1000) continue
    const origin = operatorOrigin(other.operatorUrl)
    if (!origin || refused.has(origin)) continue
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
  const refused = new Set(refusals(pools))
  if (rejectedProof(current)) {
    const origin = operatorOrigin(vault.operatorUrl)
    if (!origin) return
    refused.add(origin)
  }
  return suitablePool(pools, current, refused, { code, stake }, false)
}

export function usePoolReview(pools: OtherPools, status: Readonly<Ref<TableStatus | undefined>>) {
  let source: TableStatus | undefined
  const refused = refusals(pools)
  watch(status, current => {
    if (!current?.receiptVault) return
    source = current
    observePoolOperator(pools, current)
  }, { immediate: true, flush: 'sync' })
  return (pick?: WagerPick) => suitablePool(pools, source, refused, pick, true)
}

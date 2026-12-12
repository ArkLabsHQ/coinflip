import type { InjectionKey } from 'vue'
import { maxBeaconStake } from 'arkade-coinflip/beacon-market'
import { poolId, validPool } from './arcadeLane'
import type { TableStatus } from './beaconMarket'

export type OtherPools = Record<string, TableStatus>
export const otherPoolsKey: InjectionKey<OtherPools> = Symbol('Other pools')

// Only a suggestion for a fresh order. Switching never transfers a ticket or selects a wallet input.
export function openPoolFor(pools: OtherPools, current: TableStatus, code: number, stake: number | undefined) {
  const vault = current.receiptVault
  if (!vault || !(current.settlementDelayed || current.admissionPause) || !stake) return
  for (const [id, table] of Object.entries(pools)) {
    const other = table.receiptVault
    if (!validPool(id) || id === poolId || !other || !table.available || table.busy || table.settlementDelayed || table.admissionPause ||
        !table.maxStakeBps || table.edgeBps !== current.edgeBps || stake < table.minStakeSats ||
        other.network !== vault.network || !other.controlAssetId || other.controlAssetId === vault.controlAssetId ||
        !other.shareAssetId || other.shareAssetId === vault.shareAssetId) continue
    // Spare liquidity cannot cure a shared operator's rejection of the signature scheme.
    if (current.draw?.issue === 'unsupported-proof' || current.admissionPause === 'unsupported-proof') {
      // operatorPubkey identifies the pool wallet. Independent wallets can still use the same Ark server.
      try {
        if (new URL(other.operatorUrl).origin === new URL(vault.operatorUrl).origin) continue
      } catch { continue }
    }
    const limit = maxBeaconStake(table.navSats, table.maxStakeBps, code, table.edgeBps)
    if (stake <= limit) return { id, limit }
  }
}

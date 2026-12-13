import { selectWagerBatch, type WagerCandidate } from '@arkade-os/spellbook/odds'
import { beaconBatchLimits } from './beacon-market'

// A turn belongs to one keeper and one vault. It changes only after the send
// succeeds. A rejected, cancelled or superseded plan never consumes a turn.
const protectWagers = new WeakMap<object, Set<string>>()

export function planMixedBatch<T extends WagerCandidate>(
  keeper: object, vault: string, policy: Parameters<typeof beaconBatchLimits>[0],
  candidates: readonly T[], navSats: number, afterLiquidity?: number,
) {
  const ordinary = selectWagerBatch(candidates, beaconBatchLimits(policy, navSats))
  const mixed = afterLiquidity === undefined ? undefined
    : selectWagerBatch(candidates, beaconBatchLimits(policy, afterLiquidity))
  const conflict = !!mixed && ordinary.some(order => !mixed.includes(order))
  const includeLiquidity = !!mixed && !(conflict && protectWagers.get(keeper)?.has(vault))
  const wagers = includeLiquidity && mixed ? mixed : ordinary
  return {
    wagers, includeLiquidity,
    committed() {
      if (includeLiquidity && conflict) {
        const protectedVaults = protectWagers.get(keeper) ?? new Set<string>()
        protectedVaults.add(vault)
        protectWagers.set(keeper, protectedVaults)
      } else if (wagers.length) protectWagers.get(keeper)?.delete(vault)
    },
  }
}

import { maxBeaconStake } from 'arkade-coinflip/beacon-market'
import type { TableStatus } from './beaconMarket'

/** Pick the idle vault with the highest safe stake at the selected odds. */
export function tableWagerEquity(table: TableStatus, code: number, edgeBps = table.edgeBps) {
  const { maxStakeBps, navSats, wagerNavSats } = table
  if (!maxStakeBps || !wagerNavSats) return navSats
  return wagerNavSats.reduce((best, candidate) => {
    const bestStake = maxBeaconStake(best, maxStakeBps, code, edgeBps)
    const candidateStake = maxBeaconStake(candidate, maxStakeBps, code, edgeBps)
    return candidateStake > bestStake || candidateStake === bestStake && candidate > best ? candidate : best
  }, 0)
}

// Shared by the read-only market and the signing path. Keep the wallet SDK out of this module.
import { selectFunding, maxFundingAmount } from '@arkade-os/spellbook/funding'
import { timeOfRound } from './beacon'

export * from './beacon-games'
export { MAX_BATCH, MIN_STAKE, verifyFlipReceipt, type FlipReceipt } from './beacon-receipt'

export const MAX_BEACON_FUNDING_INPUTS = 8
const MIN_CHANGE = 330

// An admitted ticket must settle. Only an unfilled order can take the refund path.
export function settlementDelayed(round: number, now = Date.now()) {
  return now >= timeOfRound(round) * 1000 + 12_000
}

const fundingPolicy = { maxInputs: MAX_BEACON_FUNDING_INPUTS, minChange: MIN_CHANGE }

export function selectBeaconFunding<T extends { value: number }>(coins: readonly T[], stake: number): T[] {
  return selectFunding(coins, stake, fundingPolicy)
}

export function maxBeaconFundingStake(values: readonly number[], cap: number): number {
  return maxFundingAmount(values, cap, fundingPolicy)
}

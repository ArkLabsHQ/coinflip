// Shared by the read-only market and the signing path. Keep the wallet SDK out of this module.
import { selectFunding, maxFundingAmount } from '@arkade-os/spellbook/funding'
import { futureRound as futureQuicknetRound, timeOfRound as timeOfQuicknetRound } from '@arkade-os/spellbook/quicknet-clock'
import { futureRound as futureEvmnetRound, timeOfRound as timeOfEvmnetRound } from '@arkade-os/spellbook/evmnet-clock'
import { hex } from '@scure/base'
import { BEACON_TICKET_SIZE, decodeBeaconBatch } from '@arkade-os/spellbook/beacon-order'
import { summarizeWagerBatch } from '@arkade-os/spellbook/odds'
import { MAX_BATCH, decodeArcadeTicket } from './beacon-ticket'
import { quoteBeaconBet, type ArcadeGame } from './beacon-games'
import { ticketVariant } from './beacon-variant'
import { POOL_RESERVE_SATS } from './pool-protocol'
import type { PoolGameDescriptor, PoolGameSnapshot } from './pool-game-vault'

export * from './beacon-games'
export * from './beacon-variant'
export { MAX_BATCH, MIN_STAKE, sameFlipReceipt } from './beacon-ticket'
export type { FlipReceipt } from './beacon-receipt'

export const MAX_BEACON_FUNDING_INPUTS = 8
export const MAX_DIRECT_WAGER_INPUTS = 4
const MIN_CHANGE = Number(POOL_RESERVE_SATS)

type BatchPolicy = Pick<PoolGameDescriptor, 'minHouseEdgeBps' | 'maxStakeBps'>

export function beaconBatchLimits(policy: Pick<BatchPolicy, 'maxStakeBps'>, navSats: number) {
  if (!Number.isSafeInteger(navSats) || navSats < 1 || navSats > 1_000_000 ||
    !Number.isInteger(policy.maxStakeBps) || policy.maxStakeBps < 1 || policy.maxStakeBps > 2000) {
    throw new RangeError('Invalid vault exposure policy')
  }
  return {
    maxOrders: MAX_BATCH,
    capacitySats: 1_000_000 - navSats,
    exposureSats: Math.floor(navSats * policy.maxStakeBps / 10_000),
  }
}

/** Price the committed tickets without deriving a draw or publishing a player's selection. */
export function quoteBeaconBatch(policy: BatchPolicy, navSats: number, tickets: readonly Uint8Array[]) {
  const limits = beaconBatchLimits(policy, navSats)
  if (tickets.length < 1 || tickets.length > MAX_BATCH) throw new RangeError('Invalid batch size')
  const games: Partial<Record<ArcadeGame, number>> = {}
  const quotes = tickets.map(ticket => {
    const { code, stakeSats } = decodeArcadeTicket(ticket)
    const quote = quoteBeaconBet(stakeSats, code, policy.minHouseEdgeBps)
    const game = ticketVariant(code, ticket)?.game ?? quote.game
    games[game] = (games[game] ?? 0) + 1
    return { stakeSats, payoutSats: quote.payoutSats }
  })
  return { ...summarizeWagerBatch(quotes, limits), limitSats: limits.exposureSats, games }
}

/** Check the funded value against the quoted batch. Index verification stays with the caller. */
export function fundedBeaconExposure(policy: BatchPolicy, snapshot: Pick<PoolGameSnapshot, 'phase' | 'batch' | 'navSats' | 'valueSats'>) {
  const { batch: committed } = snapshot
  if (snapshot.phase !== 'funded' || !committed || typeof committed.ticketsHex !== 'string' ||
      committed.ticketsHex.length > MAX_BATCH * BEACON_TICKET_SIZE * 2 ||
      !Number.isSafeInteger(committed.round) || committed.round < 1 || committed.round > 0xffffffff ||
      typeof snapshot.navSats !== 'string' || !/^[1-9]\d{0,6}$/.test(snapshot.navSats)) throw new Error('Invalid funded batch')
  const batch = quoteBeaconBatch(policy, Number(snapshot.navSats), decodeBeaconBatch(hex.decode(committed.ticketsHex), MAX_BATCH))
  if (snapshot.valueSats !== String(BigInt(snapshot.navSats) + POOL_RESERVE_SATS + BigInt(batch.stakeSats))) {
    throw new Error('Funded value does not match pending stakes')
  }
  return batch
}

export type BeaconDrand = PoolGameDescriptor['beacon']['drand']

const quicknetClock = { timeOfRound: timeOfQuicknetRound, futureRound: futureQuicknetRound }
const evmnetClock = { timeOfRound: timeOfEvmnetRound, futureRound: futureEvmnetRound }

function beaconClock(drand?: BeaconDrand) {
  if (drand === undefined) return quicknetClock
  if (drand === 'evmnet') return evmnetClock
  throw new Error('Unsupported drand chain')
}

export function timeOfBeaconRound(round: number, drand?: BeaconDrand) {
  return beaconClock(drand).timeOfRound(round)
}

export function futureBeaconRound(seconds: number, lead: number, drand?: BeaconDrand) {
  return beaconClock(drand).futureRound(seconds, lead)
}

// An admitted ticket must settle. Only an unfilled order can take the refund path.
export function settlementDelayed(round: number, now = Date.now(), drand?: BeaconDrand) {
  return now >= timeOfBeaconRound(round, drand) * 1000 + 12_000
}

const stagedFundingPolicy = { maxInputs: MAX_BEACON_FUNDING_INPUTS, minChange: MIN_CHANGE }
const directFundingPolicy = { maxInputs: MAX_DIRECT_WAGER_INPUTS, minChange: MIN_CHANGE }

export function selectBeaconFunding<T extends { value: number }>(coins: readonly T[], stake: number, direct = false): T[] {
  return selectFunding(coins, stake, direct ? directFundingPolicy : stagedFundingPolicy)
}

export function maxBeaconFundingStake(values: readonly number[], cap: number, direct = false): number {
  return maxFundingAmount(values, cap, direct ? directFundingPolicy : stagedFundingPolicy)
}

import { fixedOddsEquityRange, minFixedOddsWins, quoteFixedOdds, maxFixedOddsStake } from '@arkade-os/spellbook/odds'

export type ArcadeGame = 'coin' | 'slots' | 'wheel' | 'dice' | 'lottery' | 'rocket'
export type Side = 'heads' | 'tails'

export function betCode(choice: Side | number) {
  const code = choice === 'heads' ? 0 : choice === 'tails' ? 1 : choice
  if (!Number.isInteger(code) || code < 0 || code > 255 ||
    (code > 2 && code < 8) || (code > 15 && code < 65) || code === 192) throw new RangeError('Invalid wager selection')
  return code
}

export function gameForBet(code: number): ArcadeGame {
  if (typeof code !== 'number') throw new RangeError('Invalid wager selection')
  betCode(code)
  if (code < 2) return 'coin'
  if (code === 2) return 'slots'
  if (code < 16) return 'wheel'
  if (code < 128) return 'dice'
  return code < 192 ? 'lottery' : 'rocket'
}

export function winsBeaconBet(code: number, roll: number) {
  if (!Number.isInteger(roll) || roll < 0 || roll >= 64) throw new RangeError('Invalid draw')
  switch (gameForBet(code)) {
    case 'coin': return roll % 2 === code
    case 'slots': return roll % 21 === 0
    case 'wheel': return roll % 8 === code - 8
    case 'lottery': return roll === code - 128
    default: return roll < code % 64
  }
}

function terms(code: number, edgeBps: number) {
  if (!Number.isInteger(edgeBps) || edgeBps < 0 || edgeBps > 1000) throw new RangeError('Invalid stake or edge')
  const game = gameForBet(code)
  const wins = game === 'coin' ? 32 : game === 'slots' ? 4 : game === 'wheel' ? 8 : game === 'lottery' ? 1 : code % 64
  return { game, wins, edgeBps, outcomes: 64 }
}

export function quoteBeaconBet(stakeSats: number, code: number, edgeBps: number) {
  if (!Number.isInteger(stakeSats) || stakeSats < 1 || stakeSats > 1_000_000) throw new RangeError('Invalid stake or edge')
  const odds = terms(code, edgeBps)
  return { game: odds.game, wins: odds.wins, ...quoteFixedOdds(stakeSats, odds) }
}

function stakeBudget(navSats: number, maxStakeBps: number) {
  if (!Number.isInteger(navSats) || navSats < 1 || navSats > 1_000_000 ||
    !Number.isInteger(maxStakeBps) || maxStakeBps < 1 || maxStakeBps > 2000) return 0
  return Math.floor(navSats * maxStakeBps / 10_000)
}

export function maxBeaconStake(navSats: number, maxStakeBps: number, code = 0, edgeBps = 0) {
  const budget = stakeBudget(navSats, maxStakeBps)
  return budget ? maxFixedOddsStake(terms(code, edgeBps), budget, 1_000_000 - navSats) : 0
}

/** Limits for a single ticket before wallet and batch checks. Only Dice and Rocket offer variable odds. */
export function beaconStakeCapacity(navSats: number, maxStakeBps: number, code: number, edgeBps: number, stakeSats: number) {
  const budget = stakeBudget(navSats, maxStakeBps)
  if (!budget || !Number.isInteger(stakeSats) || stakeSats < 1 || stakeSats > 1_000_000) {
    return { range: undefined, minWins: undefined }
  }
  const odds = terms(code, edgeBps)
  return {
    range: fixedOddsEquityRange(stakeSats, odds, maxStakeBps, 1_000_000),
    minWins: odds.game === 'dice' || odds.game === 'rocket'
      ? minFixedOddsWins(stakeSats, odds, budget, 1_000_000 - navSats) : undefined,
  }
}

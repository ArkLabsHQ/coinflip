import { gameForBet, ticketVariant, variantRoll, type ArcadeGame, type ArcadeVariant, type FlipReceipt } from 'arkade-coinflip/beacon-market'

export const games = {
  slots: { label: 'Slots', title: 'Triple Spin', action: 'Spin reels', drawing: 'Spinning…', color: '#ff8eaf' },
  coin: { label: 'Coinflip', title: 'Coinflip', action: 'Flip coin', drawing: 'Flipping…', color: '#ffc85b' },
  dice: { label: 'Dice', title: 'Roll Under', action: 'Roll dice', drawing: 'Rolling…', color: '#84e1cb' },
  wheel: { label: 'Wheel', title: 'Lucky Wheel', action: 'Spin wheel', drawing: 'Spinning…', color: '#b8a2ff' },
  rocket: { label: 'Rocket', title: 'Rocket Run', action: 'Launch rocket', drawing: 'Launching…', color: '#87caff' },
  lottery: { label: 'Lottery', title: 'Pick 64', action: 'Draw a ball', drawing: 'Drawing…', color: '#ff976e' },
} as const satisfies Record<ArcadeGame, { label: string; title: string; action: string; drawing: string; color: string }>

export const menu = Object.keys(games) as ArcadeGame[]
export const formatRate = (rate: number) => rate.toLocaleString(undefined, { maximumFractionDigits: 4 }) + '×'
export const formatChance = (count: number) => (count * 100 / 64).toLocaleString(undefined, { maximumFractionDigits: 4 }) + '%'
export const iconOf = (item: Pick<FlipReceipt, 'code' | 'ticketHex'>) =>
  ticketVariant(item.code, item.ticketHex)?.game ?? gameForBet(item.code)

/** Human-readable numbered ranges for selections whose winning outcomes wrap. */
function selectionRange(start: number, count: number, total: number) {
  const range = (first: number, last: number) => first === last ? String(first) : first + '–' + last
  const end = start + count
  return end <= total ? range(start + 1, end) : range(start + 1, total) + ' and ' + range(1, end - total)
}

export function wagerLabel(code: number, variant?: ArcadeVariant) {
  if (variant?.game === 'slots') return variant.wins === 16 ? 'First two reels match' : 'Any pair or three of a kind'
  if (variant?.game === 'wheel') return 'Pockets ' + selectionRange(variant.start, variant.wins / 8, 8)
  if (variant?.game === 'lottery') return 'Balls ' + selectionRange(variant.start, variant.wins, 64)
  switch (gameForBet(code)) {
    case 'coin': return code ? 'Tails' : 'Heads'
    case 'slots': return 'Three matching symbols'
    case 'wheel': return 'Pocket ' + (code - 7)
    case 'dice': return 'Roll under ' + (code % 64 + 1)
    case 'rocket': return 'Reach orbit in the first ' + (code % 64) + ' of 64 outcomes'
    case 'lottery': return 'Ball ' + (code - 127)
  }
}

export function outcomeLabel(code: number, roll: number, variant?: ArcadeVariant) {
  if (variant?.game === 'slots') {
    if (variant.wins === 16) return roll < variant.wins ? 'First two reels matched' : 'No match on the first two reels'
    if (roll >= variant.wins) return 'No match'
    return variantRoll(variant, roll) % 21 === 0 ? 'Three of a kind' : 'Pair matched'
  }
  if (variant?.game === 'wheel') return 'Pocket ' + (variantRoll(variant, roll) % 8 + 1)
  if (variant?.game === 'lottery') return 'Ball ' + (variantRoll(variant, roll) + 1)
  switch (gameForBet(code)) {
    case 'coin': return roll % 2 ? 'Tails' : 'Heads'
    case 'slots': return roll % 21 === 0 ? 'Three of a kind' : 'No match'
    case 'wheel': return 'Pocket ' + (roll % 8 + 1)
    case 'dice': return 'Rolled ' + (roll + 1)
    case 'rocket': return roll < code % 64 ? 'Orbit reached' : 'Rocket fell short'
    case 'lottery': return 'Ball ' + (roll + 1)
  }
}

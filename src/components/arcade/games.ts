import { gameForBet, type ArcadeGame, type FlipReceipt } from 'arkade-coinflip/beacon-vault'

export const games = {
  slots: { label: 'Slots', title: 'Triple Spin', action: 'Spin reels', drawing: 'Spinning…', duration: 520, pick: 2, color: '#ff8eaf' },
  coin: { label: 'Coinflip', title: 'Coinflip', action: 'Flip coin', drawing: 'Flipping…', duration: 480, pick: 0, color: '#ffc85b' },
  dice: { label: 'Dice', title: 'Roll Under', action: 'Roll dice', drawing: 'Rolling…', duration: 460, pick: 88, color: '#84e1cb' },
  wheel: { label: 'Wheel', title: 'Lucky Wheel', action: 'Spin wheel', drawing: 'Spinning…', duration: 620, pick: 10, color: '#b8a2ff' },
  rocket: { label: 'Rocket', title: 'Rocket Run', action: 'Launch rocket', drawing: 'Launching…', duration: 680, pick: 208, color: '#87caff' },
  lottery: { label: 'Lottery', title: 'Pick 64', action: 'Draw a ball', drawing: 'Drawing…', duration: 520, pick: 134, color: '#ff976e' },
} as const satisfies Record<ArcadeGame, { label: string; title: string; action: string; drawing: string; duration: number; pick: number; color: string }>

export const menu = Object.keys(games) as ArcadeGame[]
export const formatRate = (rate: number) => rate.toLocaleString(undefined, { maximumFractionDigits: 4 }) + '×'
export const formatChance = (count: number) => (count * 100 / 64).toLocaleString(undefined, { maximumFractionDigits: 4 }) + '%'
export const pickOf = (item: FlipReceipt) => item.code ?? (item.side === 'tails' ? 1 : 0)
export const rollOf = (item: FlipReceipt) => item.roll ?? (item.result === 'tails' ? 1 : 0)
export const iconOf = (item: FlipReceipt) => gameForBet(pickOf(item))

export function wagerLabel(code: number) {
  switch (gameForBet(code)) {
    case 'coin': return code ? 'Tails' : 'Heads'
    case 'slots': return 'Three matching symbols'
    case 'wheel': return 'Pocket ' + (code - 7)
    case 'dice': return 'Roll under ' + (code % 64 + 1)
    case 'rocket': return 'Reach orbit in the first ' + (code % 64) + ' of 64 outcomes'
    case 'lottery': return 'Ball ' + (code - 127)
  }
}

export function outcomeLabel(code: number, roll: number) {
  switch (gameForBet(code)) {
    case 'coin': return roll % 2 ? 'Tails' : 'Heads'
    case 'slots': return roll % 21 === 0 ? 'Three of a kind' : 'No match'
    case 'wheel': return 'Pocket ' + (roll % 8 + 1)
    case 'dice': return 'Rolled ' + (roll + 1)
    case 'rocket': return roll < code % 64 ? 'Orbit reached' : 'Rocket fell short'
    case 'lottery': return 'Ball ' + (roll + 1)
  }
}

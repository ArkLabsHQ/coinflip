import { hex } from '@scure/base'
import {
  quoteBeaconBatch, quoteBeaconBet, ticketVariant, variantCode, variantCovers, variantRoll, variantTicketId, winsBeaconBet,
  type ArcadeVariant,
} from 'arkade-coinflip/dist/beacon-market.js'
import { encodeTicket } from 'arkade-coinflip/dist/beacon-receipt.js'

const script = Uint8Array.of(0x51, 0x20, ...new Uint8Array(32).fill(11))
const id = Uint8Array.from({ length: 16 }, (_, i) => i + 17)
const stake = 500
const expiry = 1_798_000_000
const rolls = Array.from({ length: 64 }, (_, i) => i)

function variants(game: ArcadeVariant['game'], sizes: number[], starts: number): ArcadeVariant[] {
  return sizes.flatMap(wins => Array.from({ length: starts }, (_, start) => ({ game, wins, start })))
}

function encoded(variant: ArcadeVariant, ticketId = id) {
  return encodeTicket(script, stake, variantCode(variant), expiry, variantTicketId(ticketId, variant))
}

describe('Arcade variant tickets', () => {
  const slots = variants('slots', [16, 40], 1)
  const wheel = variants('wheel', [16, 32], 8)
  const lottery = variants('lottery', [4, 8, 16, 32], 64)

  it('round-trips every presentation and keeps the remaining ticket ID bytes intact', () => {
    const original = Uint8Array.from(id)
    for (const variant of [...slots, ...wheel, ...lottery]) {
      const tagged = variantTicketId(id, variant)
      const code = variantCode(variant)
      const bytes = encoded(variant)
      expect(tagged).toHaveLength(16)
      expect(tagged.subarray(4)).toEqual(original.subarray(4))
      expect(ticketVariant(code, bytes)).toEqual(variant)
      expect(ticketVariant(code, hex.encode(bytes))).toEqual(variant)
    }
    expect(id).toEqual(original)
  })

  it('ignores legacy tickets, unknown versions and tags with impossible selections', () => {
    const variant = { game: 'lottery', start: 63, wins: 16 } as const
    const base = encoded(variant)
    const code = variantCode(variant)
    expect(ticketVariant(code, encodeTicket(script, stake, code, expiry, id))).toBeUndefined()
    expect(ticketVariant(code, base.subarray(1))).toBeUndefined()
    expect(ticketVariant(code, hex.encode(base) + 'ab')).toBeUndefined()
    expect(ticketVariant(code, hex.encode(base).replace(/../, 'hi'))).toBeUndefined()
    expect(ticketVariant(96, base)).toBeUndefined()
    const wrongVersion = Uint8Array.from(base)
    wrongVersion[44] ^= 1
    expect(ticketVariant(code, wrongVersion)).toBeUndefined()
    const reservedGame = Uint8Array.from(base)
    reservedGame[45] = 0
    expect(ticketVariant(code, reservedGame)).toBeUndefined()
    const invalidWheelStart = Uint8Array.from(base)
    invalidWheelStart[45] = 0x88
    expect(ticketVariant(code, invalidWheelStart)).toBeUndefined()
    const mismatchedOdds = Uint8Array.from(base)
    mismatchedOdds[36] = 104 // The 40-outcome threshold is exclusive to Slots.
    expect(ticketVariant(104, mismatchedOdds)).toBeUndefined()
    const invalidStake = Uint8Array.from(base)
    invalidStake[32]--
    expect(ticketVariant(code, invalidStake)).toBeUndefined()
    const invalidExpiry = Uint8Array.from(base)
    invalidExpiry.fill(0, 37, 42)
    expect(ticketVariant(code, invalidExpiry)).toBeUndefined()
  })

  it('rejects invalid variants and requires a full random ticket ID', () => {
    for (const wrong of [
      { game: 'dice', start: 0, wins: 16 },
      { game: 'slots', start: 1, wins: 16 },
      { game: 'slots', start: 0, wins: 32 },
      { game: 'wheel', start: 8, wins: 16 },
      { game: 'wheel', start: 0, wins: 8 },
      { game: 'lottery', start: 64, wins: 8 },
      { game: 'lottery', start: -1, wins: 8 },
      { game: 'lottery', start: 0.1, wins: 8 },
      { game: 'lottery', start: 0, wins: 64 },
      { game: 'lottery', start: 0, wins: NaN },
    ]) expect(() => variantCode(wrong as ArcadeVariant)).toThrow(RangeError)
    expect(() => variantTicketId(new Uint8Array(15), slots[0])).toThrow(RangeError)
    expect(() => variantTicketId(new Uint8Array(17), slots[0])).toThrow(RangeError)
    for (const roll of [-1, 0.5, 64]) expect(() => variantRoll(slots[0], roll)).toThrow(RangeError)
  })

  it('permutes every outcome without changing the verifier’s winner set', () => {
    for (const variant of [...slots, ...wheel, ...lottery]) {
      const code = variantCode(variant)
      const mapped = rolls.map(roll => variantRoll(variant, roll))
      expect(new Set(mapped).size).toBe(64)
      expect(quoteBeaconBet(stake, code, 100).wins).toBe(variant.wins)
      const displayedWins = mapped.map(roll => {
        switch (variant.game) {
          case 'slots': {
            const first = Math.floor(roll / 16), middle = Math.floor(roll / 4) % 4, last = roll % 4
            return first === middle || (variant.wins === 40 && (first === last || middle === last))
          }
          case 'wheel': return variantCovers(variant, roll % 8)
          case 'lottery': return variantCovers(variant, roll)
        }
      })
      expect(displayedWins).toEqual(rolls.map(roll => winsBeaconBet(code, roll)))
    }
    expect(rolls.map(roll => variantRoll(undefined, roll))).toEqual(rolls)
  })

  it('wraps selections across the last pocket and ball', () => {
    const wheelWrap = { game: 'wheel', wins: 32, start: 7 } as const
    const lotteryWrap = { game: 'lottery', wins: 4, start: 62 } as const
    expect(rolls.slice(0, 8).filter(pocket => variantCovers(wheelWrap, pocket))).toEqual([0, 1, 2, 7])
    expect(rolls.filter(ball => variantCovers(lotteryWrap, ball))).toEqual([0, 1, 62, 63])
    expect(variantCovers(wheelWrap, 8)).toBe(false)
    expect(variantCovers(lotteryWrap, -1)).toBe(false)
  })

  it('shows committed presentation in batch counts while pricing the covenant code', () => {
    const chosen = [slots[0], wheel[7], lottery[63]]
    const terms = { maxStakeBps: 2000, minHouseEdgeBps: 100 }
    const legacy = chosen.map(variant =>
      encodeTicket(script, stake, variantCode(variant), expiry, id))
    const { games, ...totals } = quoteBeaconBatch(terms, 142_704, [...chosen.map(v => encoded(v)), legacy[0]])
    const allLegacy = quoteBeaconBatch(terms, 142_704, [...legacy, legacy[0]])
    expect(games).toEqual({ slots: 1, wheel: 1, lottery: 1, dice: 1 })
    expect(allLegacy).toEqual({ ...totals, games: { dice: 4 } })
  })
})

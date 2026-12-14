import { describe, expect, it } from 'vitest'
import { hex } from '@scure/base'
import { encodeTicket } from 'arkade-coinflip/beacon-receipt'
import { variantCode, variantTicketId, type ArcadeVariant } from 'arkade-coinflip/beacon-market'
import { iconOf, outcomeLabel, wagerLabel } from './games'

describe('Arcade wager labels', () => {
  it('distinguishes slot rules and labels the actual winning reels', () => {
    const firstTwo = { game: 'slots', wins: 16, start: 0 } as const
    const anyPair = { game: 'slots', wins: 40, start: 0 } as const
    const firstCode = variantCode(firstTwo), pairCode = variantCode(anyPair)
    expect(wagerLabel(firstCode, firstTwo)).toBe('First two reels match')
    expect(outcomeLabel(firstCode, 15, firstTwo)).toBe('First two reels matched')
    expect(outcomeLabel(firstCode, 16, firstTwo)).toBe('No match on the first two reels')
    expect(wagerLabel(pairCode, anyPair)).toBe('Any pair or three of a kind')
    expect(outcomeLabel(pairCode, 0, anyPair)).toBe('Three of a kind')
    expect(outcomeLabel(pairCode, 1, anyPair)).toBe('Pair matched')
    expect(outcomeLabel(pairCode, 39, anyPair)).toBe('Three of a kind')
    expect(outcomeLabel(pairCode, 40, anyPair)).toBe('No match')
  })

  it('formats wrapping wheel and lottery groups using one-based labels', () => {
    const wheel = { game: 'wheel', wins: 16, start: 7 } as const
    const lottery = { game: 'lottery', wins: 4, start: 62 } as const
    expect(wagerLabel(variantCode(wheel), wheel)).toBe('Pockets 8 and 1')
    expect(outcomeLabel(variantCode(wheel), 0, wheel)).toBe('Pocket 8')
    expect(outcomeLabel(variantCode(wheel), 15, wheel)).toBe('Pocket 1')
    expect(outcomeLabel(variantCode(wheel), 16, wheel)).toBe('Pocket 2')
    expect(wagerLabel(variantCode(lottery), lottery)).toBe('Balls 63–64 and 1–2')
    expect(outcomeLabel(variantCode(lottery), 0, lottery)).toBe('Ball 63')
    expect(outcomeLabel(variantCode(lottery), 3, lottery)).toBe('Ball 2')
    expect(outcomeLabel(variantCode(lottery), 4, lottery)).toBe('Ball 3')
  })

  it('uses the game committed in a ticket and falls back for historical receipts', () => {
    const variant: ArcadeVariant = { game: 'lottery', wins: 8, start: 40 }
    const code = variantCode(variant)
    const script = hex.decode('5120' + '11'.repeat(32))
    const id = new Uint8Array(16)
    const build = (nonce: Uint8Array) => hex.encode(encodeTicket(script, 500, code, 1_798_000_000, nonce))
    expect(iconOf({ code, ticketHex: build(variantTicketId(id, variant)) })).toBe('lottery')
    expect(iconOf({ code, ticketHex: build(id) })).toBe('dice')
    expect(iconOf({ code, ticketHex: 'bad-ticket' })).toBe('dice')
    expect(wagerLabel(8)).toBe('Pocket 1')
    expect(wagerLabel(128)).toBe('Ball 1')
    expect(outcomeLabel(2, 21)).toBe('Three of a kind')
  })
})

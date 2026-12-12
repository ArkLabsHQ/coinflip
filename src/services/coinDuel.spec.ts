import { describe, expect, it } from 'vitest'
import { verifyQuicknet } from '@arkade-os/spellbook/quicknet'
import { duelSide, readDuel } from './coinDuel'

const waiting = {
  id: '11'.repeat(16), host: '22'.repeat(16), side: 0 as const, guest: null, round: null, expiresAt: 1_800_000_000_000,
}
const match = { ...waiting, guest: '33'.repeat(16), round: 34_739_869 }
const proof = 'b4e8d7936bbd0a2b935855bc4bff29855c95ad2e4ec86d19474f959e518af12227cbf88be4cdd70c22d7752ed4e22438'

describe('two-player Coinflip', () => {
  it('only assigns a side to a matched room and derives a reproducible coin from its round', () => {
    expect(() => duelSide(waiting, proof)).toThrow()
    expect(verifyQuicknet(match.round, proof)).toBe(true)
    expect(verifyQuicknet(match.round + 1, proof)).toBe(false)
    expect(duelSide(readDuel(match, waiting.id, waiting), proof)).toBe(1)
  })

  it('rejects inconsistent seats or a changed invitation before using the draw', () => {
    for (const invalid of [
      null, { ...waiting, side: 2 }, { ...waiting, round: match.round }, { ...match, guest: match.host },
      { ...match, guest: 'invalid' }, { ...match, round: null }, { ...match, round: -1 }, { ...match, round: 1.1 },
      { ...match, host: '44'.repeat(16) }, { ...match, side: 1 }, { ...match, id: 'ff'.repeat(16) },
    ]) expect(() => readDuel(invalid, waiting.id, waiting)).toThrow()
  })

  it('cannot reopen a taken seat, substitute a player or assign a different round', () => {
    expect(readDuel(match, match.id, match)).toEqual(match)
    for (const changed of [waiting, { ...match, guest: '55'.repeat(16) }, { ...match, round: match.round + 1 }]) {
      expect(() => readDuel(changed, match.id, match)).toThrow()
    }
  })
})

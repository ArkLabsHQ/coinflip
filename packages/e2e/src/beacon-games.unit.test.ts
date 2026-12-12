import { createHash } from 'node:crypto'
import {
  betCode, drawFlip, encodeTicket, fundedBeaconExposure, gameForBet, maxBeaconStake, quoteBeaconBet, verifyFlipReceipt, winsBeaconBet,
  type ArcadeGame, type FlipReceipt, type Side,
} from 'arkade-coinflip/dist/beacon-vault.js'

type Rule = { game: ArcadeGame; winners: number[] }

const rolls = Array.from({ length: 64 }, (_, roll) => roll)
const rules = new Map<number, Rule>()

function rule(code: number, game: ArcadeGame, winners: number[]) {
  rules.set(code, { game, winners })
}

for (const code of [0, 1]) rule(code, 'coin', rolls.filter(roll => (roll & 1) === code))
rule(2, 'slots', [0, 21, 42, 63])
for (let sector = 0; sector < 8; sector++) rule(8 + sector, 'wheel', rolls.filter(roll => (roll & 7) === sector))
for (let threshold = 1; threshold <= 63; threshold++) {
  rule(64 + threshold, 'dice', rolls.slice(0, threshold))
  rule(192 + threshold, 'rocket', rolls.slice(0, threshold))
}
for (const chosen of rolls) rule(128 + chosen, 'lottery', [chosen])

function expectedGross(stake: number, wins: number, edgeBps: number) {
  return Number(BigInt(stake) * 64n * BigInt(10_000 - edgeBps) / (10_000n * BigInt(wins)))
}

function expectedCap(nav: number, maxStakeBps: number, wins: number, edgeBps: number) {
  const budget = BigInt(nav) * BigInt(maxStakeBps) / 10_000n
  const denominator = 10_000n * BigInt(wins)
  const profitNumerator = 64n * BigInt(10_000 - edgeBps) - denominator
  if (profitNumerator <= 0n) return 0
  const riskCap = Number(((budget + 1n) * denominator - 1n) / profitNumerator)
  const cap = Math.min(1_000_000 - nav, Number(budget), riskCap)
  return expectedGross(cap, wins, edgeBps) > cap ? cap : 0
}

const published = {
  round: 34739869,
  signature: 'b4e8d7936bbd0a2b935855bc4bff29855c95ad2e4ec86d19474f959e518af12227cbf88be4cdd70c22d7752ed4e22438',
  randomness: 'b094366724aaa3f95d3d5ece2e7734615fed4a115bf3ba75510cdada9e30d6ce',
}
const payoutProgram = Buffer.alloc(32, 0x22)
const payoutScript = Buffer.concat([Buffer.of(0x51, 0x20), payoutProgram])
const nonce = Buffer.alloc(16, 0x43)
const expires = 1_797_011_000
const stake = 1001
const edgeBps = 100

describe('funded Arcade exposure', () => {
  const descriptor = { minHouseEdgeBps: 100, maxStakeBps: 2000 }
  const ticket = (code: number, amount = 500) =>
    Buffer.from(encodeTicket(payoutScript, amount, code, expires, nonce)).toString('hex')
  const snapshot = {
    phase: 'funded' as const, navSats: '100000', valueSats: '100830',
    batch: { round: published.round, ticketsHex: ticket(0) },
  }

  it('distinguishes all-win payout and loss from admission reserve without revealing a ticket', () => {
    const expected = {
      count: 1, stakeSats: 500, maxPayoutSats: 990, maxLossSats: 490,
      exposureSats: 500, limitSats: 20_000, games: { coin: 1 },
    }
    expect(fundedBeaconExposure(descriptor, snapshot)).toEqual(expected)
    expect(fundedBeaconExposure(descriptor, { ...snapshot, batch: { ...snapshot.batch, ticketsHex: ticket(1) } })).toEqual(expected)
    const mixed = { ...snapshot, valueSats: '101830', batch: { ...snapshot.batch, ticketsHex: ticket(0) + ticket(1) + ticket(2) } }
    expect(fundedBeaconExposure(descriptor, mixed)).toEqual({
      count: 3, stakeSats: 1500, maxPayoutSats: 9900, maxLossSats: 8400,
      exposureSats: 8420, limitSats: 20_000, games: { coin: 2, slots: 1 },
    })
  })

  it('rejects mismatched escrow, oversized batches, invalid selections, cap violations and nonpaying odds', () => {
    expect(() => fundedBeaconExposure(descriptor, { ...snapshot, valueSats: '100500' })).toThrow(/pending stakes/)
    expect(() => fundedBeaconExposure(descriptor, { ...snapshot, phase: 'idle' })).toThrow()
    expect(() => fundedBeaconExposure(descriptor, { ...snapshot, navSats: '1e5' })).toThrow()
    expect(() => fundedBeaconExposure(descriptor, { ...snapshot, navSats: '999501', valueSats: '1000331' })).toThrow(/capacity/)
    const malformed = ticket(0).slice(0, 72) + '03' + ticket(0).slice(74)
    for (const ticketsHex of ['', '01', 'zz'.repeat(58), ticket(0).repeat(7), malformed, ticket(191)]) {
      expect(() => fundedBeaconExposure(descriptor, { ...snapshot, batch: { ...snapshot.batch, ticketsHex } })).toThrow()
    }
    expect(() => fundedBeaconExposure({ ...descriptor, minHouseEdgeBps: 1000 },
      { ...snapshot, batch: { ...snapshot.batch, ticketsHex: ticket(255) } })).toThrow(/payout/)
  })
})

function ticketBytes(code: number) {
  const ticket = Buffer.alloc(58)
  payoutProgram.copy(ticket)
  ticket.writeUInt32LE(stake, 32)
  ticket[36] = code
  ticket.writeUIntLE(expires, 37, 5)
  nonce.copy(ticket, 42)
  return ticket
}

function drawByte(ticket: Uint8Array, slot: number) {
  return createHash('sha256').update('coinflip/quicknet/v1')
    .update(Buffer.from(published.signature, 'hex')).update(ticket).update(Buffer.of(slot)).digest()[0]
}

describe('Beacon Arcade game math', () => {
  it('classifies all 256 ticket codes and enumerates each valid paytable', () => {
    expect(rules.size).toBe(201)
    for (let code = 0; code <= 255; code++) {
      const expected = rules.get(code)
      if (!expected) {
        expect(() => betCode(code)).toThrow(RangeError)
        expect(() => gameForBet(code)).toThrow(RangeError)
        continue
      }
      expect({ code: betCode(code), game: gameForBet(code), winners: rolls.filter(roll => winsBeaconBet(code, roll)) })
        .toEqual({ code, ...expected })
    }
    expect(betCode('heads')).toBe(0)
    expect(betCode('tails')).toBe(1)
    for (const invalid of [-1, 1.5, 256, Infinity, NaN]) expect(() => betCode(invalid)).toThrow(RangeError)
    for (const invalid of [-1, 1.5, 64, Infinity, NaN]) expect(() => winsBeaconBet(2, invalid)).toThrow(RangeError)
  })

  it('quotes integer payouts and charges exposure to the larger of stake and net winnings', () => {
    for (const [code, { game, winners }] of rules) {
      for (const stakeSats of [500, 501, 1111, 1_000_000]) {
        for (const edge of [0, 100, 999, 1000]) {
          const payoutSats = expectedGross(stakeSats, winners.length, edge)
          expect({ code, ...quoteBeaconBet(stakeSats, code, edge) }).toEqual({
            code, game, wins: winners.length, payoutSats, exposureSats: Math.max(stakeSats, payoutSats - stakeSats),
          })
        }
      }
    }
    expect(quoteBeaconBet(501, 2, 100)).toEqual({ game: 'slots', wins: 4, payoutSats: 7935, exposureSats: 7434 })
    expect(quoteBeaconBet(501, 101, 100)).toEqual({ game: 'dice', wins: 37, payoutSats: 857, exposureSats: 501 })
    expect(quoteBeaconBet(500, 191, 100).exposureSats).toBe(31_180)
    for (const invalid of [0, -1, 500.5, 1_000_001]) expect(() => quoteBeaconBet(invalid, 0, 100)).toThrow(RangeError)
    for (const invalid of [-1, 0.1, 1001]) expect(() => quoteBeaconBet(500, 0, invalid)).toThrow(RangeError)
  })

  it.each([
    [600_000, 2000, 100], [101_117, 1973, 0], [30_001, 1973, 999],
    [999_500, 2000, 100], [999_999, 2000, 100], [1_000_000, 2000, 100],
    [50_000, 1, 100], [401_000, 1370, 1000],
  ])('caps every valid code at NAV %i with budget %i bps and edge %i bps', (nav, maxStakeBps, edge) => {
    for (const [code, { winners }] of rules) {
      const actual = maxBeaconStake(nav, maxStakeBps, code, edge)
      expect([code, actual]).toEqual([code, expectedCap(nav, maxStakeBps, winners.length, edge)])
    }
  })

  it('keeps the original coin limit and handles rounding at the NAV ceiling', () => {
    expect(maxBeaconStake(600_000, 2000)).toBe(120_000)
    expect(maxBeaconStake(999_500, 2000, 2, 100)).toBe(500)
    expect(maxBeaconStake(999_999, 2000, 2, 100)).toBe(1)
    expect(maxBeaconStake(999_999, 2000, 0, 100)).toBe(0)
    expect(maxBeaconStake(600_000, 2000, 255, 1000)).toBe(0)
    expect(maxBeaconStake(0, 2000)).toBe(0)
    expect(maxBeaconStake(1_000_001, 2000)).toBe(0)
    expect(maxBeaconStake(600_000, 2001)).toBe(0)
  })

  it.each<[Side, number, number]>([['heads', 0, 0], ['tails', 1, 5]])(
    'preserves the %s ticket bytes and checks the Arcade draw and payout', (side, code, slot) => {
      const ticket = ticketBytes(code)
      const roll = drawByte(ticket, slot) & 63
      const result = roll & 1 ? 'tails' : 'heads'
      const payoutSats = result === side ? expectedGross(stake, 32, edgeBps) : 0
      expect(Buffer.from(encodeTicket(payoutScript, stake, side, expires, nonce))).toEqual(ticket)
      expect(drawFlip(Buffer.from(published.signature, 'hex'), ticket, slot, edgeBps)).toEqual({
        code, roll, side, result, payoutSats, stakeSats: stake, script: new Uint8Array(payoutScript),
      })
      const receipt: FlipReceipt = {
        ...published, orderTxid: '11'.repeat(32), txid: '22'.repeat(32), ticketHex: ticket.toString('hex'),
        slot, code, roll, side, result, payoutSats, stakeSats: stake, edgeBps,
      }
      expect(verifyFlipReceipt(receipt)).toBe(true)
      expect(verifyFlipReceipt({ ...receipt, payoutSats: payoutSats + 1 })).toBe(false)
      expect(verifyFlipReceipt({ ...receipt, roll: undefined } as unknown as FlipReceipt)).toBe(false)
      expect(verifyFlipReceipt({ ...receipt, roll: roll ^ 2 })).toBe(false)
    },
  )

  it('requires both game code and roll for Arcade slot receipts', () => {
    const code = 2, slot = 4
    const ticket = ticketBytes(code)
    const roll = drawByte(ticket, slot) & 63
    const payoutSats = [0, 21, 42, 63].includes(roll) ? expectedGross(stake, 4, edgeBps) : 0
    const base: Omit<FlipReceipt, 'code' | 'roll'> = {
      ...published, orderTxid: '33'.repeat(32), txid: '44'.repeat(32), ticketHex: ticket.toString('hex'),
      slot, payoutSats, stakeSats: stake, edgeBps,
    }
    const receipt = { ...base, code, roll }
    expect(verifyFlipReceipt(receipt)).toBe(true)
    expect(verifyFlipReceipt({ ...receipt, round: receipt.round + 1 })).toBe(false)
    expect(verifyFlipReceipt({ ...receipt, signature: '00'.repeat(48) })).toBe(false)
    expect(verifyFlipReceipt({ ...receipt, randomness: '00'.repeat(32) })).toBe(false)
    expect(verifyFlipReceipt({ ...receipt, payoutSats: receipt.payoutSats + 1 })).toBe(false)
    expect(verifyFlipReceipt({ ...receipt, roll: roll ^ 1 })).toBe(false)
    expect(verifyFlipReceipt(receipt)).toBe(true)
    const validateUntrusted = (input: unknown) => verifyFlipReceipt(input as FlipReceipt)
    expect(validateUntrusted(base)).toBe(false)
    expect(validateUntrusted({ ...base, roll })).toBe(false)
    expect(validateUntrusted({ ...base, code })).toBe(false)
    expect(verifyFlipReceipt({ ...base, code, roll, result: 'heads' })).toBe(false)
  })
})

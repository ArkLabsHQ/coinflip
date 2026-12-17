import { encodeTicket, quoteBeaconBatch } from 'arkade-coinflip/dist/beacon-vault.js'
import { decodeLiquidityOrder, encodeLiquidityOrder, quoteLiquidityOrder, type LiquidityOrder } from 'arkade-coinflip/dist/liquidity-order'

const deposit: LiquidityOrder = {
  kind: 'deposit', payout: new Uint8Array(32).fill(0xa6), amount: 0x010203n, minimum: 0x0102030405n,
  expires: 1_700_000_000, nonce: Uint8Array.from({ length: 16 }, (_, i) => i),
}
const withdraw: LiquidityOrder = {
  ...deposit, kind: 'withdraw', amount: 10_000_000_000n, minimum: 9_925n,
}
const policy = { depositFeeBps: 50, withdrawalFeeBps: 75 }
const state = { navSats: 100_000n, supply: 100_000_000_000n }

describe('liquidity order encoding', () => {
  it('encodes the packet byte for byte and decodes an offset view', () => {
    const bytes = encodeLiquidityOrder(deposit)
    expect(bytes).toHaveLength(66)
    expect(Buffer.from(bytes).toString('hex')).toBe(
      '01' + 'a6'.repeat(32) + '030201000000' + '050403020100' + '00f1536500' + '000102030405060708090a0b0c0d0e0f',
    )
    const buffer = Buffer.concat([Buffer.alloc(5), bytes, Buffer.alloc(3)])
    const view = buffer.subarray(5, 71)
    const read = decodeLiquidityOrder(view)
    view.fill(0)
    expect(read).toEqual(deposit)
  })

  it('supports each kind at its maximum amounts and the highest valid expiry', () => {
    const maximums: LiquidityOrder[] = [
      { ...deposit, amount: 1_000_000n, minimum: 1_000_000_000_000n, expires: 0xffffffff },
      { ...withdraw, amount: 1_000_000_000_000n, minimum: 1_000_000n, expires: 0xffffffff },
      { ...withdraw, cashOnly: true, amount: 1_000_000_000_000n, minimum: 5_000_000n, expires: 0xffffffff },
      { ...withdraw, partialFill: true, amount: 1_000_000_000_000n, minimum: 5_000_000n, expires: 0xffffffff },
    ]
    for (const [i, order] of maximums.entries()) {
      const bytes = encodeLiquidityOrder(order)
      expect(bytes[0]).toBe(i + 1)
      expect(decodeLiquidityOrder(bytes)).toEqual(order)
    }
  })

  it('rejects malformed or out-of-range fields on decode', () => {
    const bytes = encodeLiquidityOrder(deposit)
    expect(() => decodeLiquidityOrder(bytes.subarray(1))).toThrow(/size/)
    expect(() => decodeLiquidityOrder(Buffer.concat([bytes, Buffer.alloc(1)]))).toThrow(/size/)
    for (const [i, value, field] of [[0, 5, 'kind'], [38, 1, 'amount'], [44, 1, 'minimum'], [49, 1, 'expiry']] as const) {
      const malformed = bytes.slice()
      malformed[i] = value
      expect(() => decodeLiquidityOrder(malformed)).toThrow(field)
    }
  })

  it('rejects invalid programs, moments and amounts on encode', () => {
    const invalid: Partial<LiquidityOrder>[] = [
      { payout: new Uint8Array(34) }, { nonce: new Uint8Array(15) }, { expires: 499_999_999 },
      { expires: 0x100000000 }, { expires: 1_700_000_000.5 }, { amount: 0n },
      { minimum: 0n }, { amount: 1_000_001n }, { minimum: 1_000_000_000_001n },
    ]
    for (const patch of invalid) expect(() => encodeLiquidityOrder({ ...deposit, ...patch })).toThrow(RangeError)
  })
})

describe('liquidity order quotes', () => {
  it('matches the LiquidityBatch model at the mixed admission exposure boundary', () => {
    const script = Uint8Array.of(0x51, 0x20, ...deposit.payout)
    const tickets = [
      encodeTicket(script, 500, 'heads', deposit.expires, new Uint8Array(16).fill(1)),
      encodeTicket(script, 575, 80, deposit.expires, new Uint8Array(16).fill(2)),
    ]
    const terms = { minHouseEdgeBps: 100, maxStakeBps: 2000 }
    const opening = { navSats: 10_000n, supply: 10_000n }
    const added = quoteLiquidityOrder(policy, opening, { ...deposit, amount: 1200n, minimum: 1190n }, { value: 1530n, shares: 0n })
    const removed = quoteLiquidityOrder(policy, opening, { ...withdraw, amount: 1000n, minimum: 800n }, { value: 330n, shares: 1500n })
    expect(added).toMatchObject({ nextNavSats: 11200n, memberShares: 1194n, feeSats: 6n })
    expect(removed).toMatchObject({ nextNavSats: 9008n, memberShares: 500n, feeSats: 8n })
    expect(quoteBeaconBatch(terms, Number(added.nextNavSats), tickets)).toMatchObject({
      stakeSats: 1075, exposureSats: 2202, limitSats: 2240,
    })
    for (const nav of [opening.navSats, removed.nextNavSats]) {
      expect(() => quoteBeaconBatch(terms, Number(nav), tickets)).toThrow(/exposure/)
    }
  })

  const subscribe = { ...deposit, amount: 10_000n, minimum: 9_950_000_000n }
  const cash = { value: 10_330n, shares: 0n }

  it('retains the deposit fee in the vault and returns the carrier and minted shares', () => {
    expect(quoteLiquidityOrder(policy, state, subscribe, cash)).toEqual({
      nextNavSats: 110_000n, nextSupply: 109_950_000_000n, feeSats: 50n, memberSats: 330n, memberShares: 9_950_000_000n,
    })
  })

  it('retains the withdrawal fee in the vault and returns the unburned shares', () => {
    expect(quoteLiquidityOrder(policy, state, withdraw, { value: 330n, shares: 11_000_000_000n })).toEqual({
      nextNavSats: 90_075n, nextSupply: 90_000_000_000n, feeSats: 75n, memberSats: 10_255n, memberShares: 1_000_000_000n,
    })
  })

  it('rounds fees up and share issuance or gross redemption down', () => {
    const uneven = { navSats: 7n, supply: 11n }
    expect(quoteLiquidityOrder(policy, uneven, { ...deposit, amount: 3n, minimum: 3n }, { value: 333n, shares: 0n })).toEqual({
      nextNavSats: 10n, nextSupply: 14n, feeSats: 1n, memberSats: 330n, memberShares: 3n,
    })
    expect(quoteLiquidityOrder(policy, uneven, { ...withdraw, amount: 5n, minimum: 2n }, { value: 330n, shares: 5n })).toEqual({
      nextNavSats: 5n, nextSupply: 6n, feeSats: 1n, memberSats: 332n, memberShares: 0n,
    })
  })

  it('enforces user minimums, the carrier, and the deposited asset shape', () => {
    expect(() => quoteLiquidityOrder(policy, state, { ...subscribe, minimum: subscribe.minimum + 1n }, cash)).toThrow(/minimum shares/)
    expect(() => quoteLiquidityOrder(policy, state, { ...withdraw, minimum: withdraw.minimum + 1n },
      { value: 330n, shares: withdraw.amount })).toThrow(/minimum sats/)
    expect(() => quoteLiquidityOrder(policy, state, subscribe, { ...cash, value: 10_329n })).toThrow(/deposit change/)
    expect(() => quoteLiquidityOrder(policy, state, subscribe, { ...cash, shares: 1n })).toThrow(/without shares/)
    expect(() => quoteLiquidityOrder(policy, state, withdraw, { value: 329n, shares: withdraw.amount })).toThrow(/input value/)
    expect(() => quoteLiquidityOrder(policy, state, withdraw, { value: 330n, shares: withdraw.amount - 1n })).toThrow(/share burn/)
    expect(() => quoteLiquidityOrder(policy, state, withdraw, { value: 330n, shares: state.supply + 1n })).toThrow(/held shares/)
  })

  it('rejects a retirement or capacity overflow in a mixed batch', () => {
    expect(() => quoteLiquidityOrder(policy, state, { ...withdraw, amount: state.supply },
      { value: 330n, shares: state.supply })).toThrow(/standalone retirement/)
    expect(() => quoteLiquidityOrder(policy, { ...state, navSats: 999_999n }, subscribe, cash)).toThrow(/resulting NAV/)
    expect(() => quoteLiquidityOrder(policy, { ...state, supply: 1_000_000_000_000n }, subscribe, cash)).toThrow(/resulting supply/)
  })
})

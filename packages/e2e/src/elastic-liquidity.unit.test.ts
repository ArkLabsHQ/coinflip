import {
  decodeLiquidityOrder, encodeLiquidityOrder, quoteElasticLiquidityOrder, quoteElasticScale,
  quoteLiquidityOrder, type LiquidityOrder,
} from 'arkade-coinflip/dist/liquidity-order'

const policy = { depositFeeBps: 50, withdrawalFeeBps: 75 }
const initial = { phase: 'idle', activeCount: 0, navSats: 100_000n, supply: 100_000_000_000n }
const parked = { phase: 'idle', navSats: 0n }
const exit: LiquidityOrder = {
  kind: 'withdraw', amount: initial.supply / 10n, minimum: 1n, expires: 1_800_000_000,
  payout: new Uint8Array(32).fill(1), nonce: new Uint8Array(16).fill(2),
}
const owner = { value: 330n, shares: initial.supply }

describe('elastic vaults', () => {
  it('moves equity into four games and returns their full net results to the same treasury', () => {
    let bank = initial
    for (let lane = 1; lane <= 4; lane++) {
      const { bankNav, activeCount, gameNav } = quoteElasticScale(bank, parked, 20_000n)
      expect(activeCount).toBe(lane)
      expect(bankNav + gameNav).toBe(bank.navSats)
      bank = { ...bank, activeCount, navSats: bankNav }
    }
    expect(() => quoteElasticScale(bank, parked, 2500n)).toThrow(/parked/)
    for (const net of [500n, -490n, 500n, -490n]) {
      const { bankNav, activeCount, gameNav } = quoteElasticScale(bank, { ...parked, navSats: 20_000n + net }, 0n)
      expect(gameNav).toBe(0n)
      bank = { ...bank, activeCount, navSats: bankNav }
    }
    expect(bank).toEqual({ ...initial, navSats: 100_020n })
  })

  it('checks exposure, slot state and room to merge at the maximum equity', () => {
    const active = { ...initial, activeCount: 1 }
    const game = { ...parked, navSats: 20_000n }
    expect(() => quoteElasticScale(initial, parked, 2499n)).toThrow(/split amount/)
    expect(() => quoteElasticScale(initial, parked, 50_001n)).toThrow(/half/)
    expect(() => quoteElasticScale(active, game, 2500n)).toThrow(/parked/)
    expect(() => quoteElasticScale(active, { ...game, phase: 'funded' }, 0n)).toThrow(/pending/)
    expect(() => quoteElasticScale(active, parked, 0n)).toThrow(/active/)
    const large = { ...initial, navSats: 5_000_000n }
    expect(() => quoteElasticScale(large, parked, 999_999n)).toThrow(/headroom/)
    expect(quoteElasticScale(large, parked, 1_000_000n)).toEqual({ bankNav: 4_000_000n, gameNav: 1_000_000n, activeCount: 1 })
  })

  it('binds cash-only consent to the order independently of its payout minimum', () => {
    const cashOrder = { ...exit, cashOnly: true as const }
    const bytes = encodeLiquidityOrder(cashOrder)
    expect(bytes[0]).toBe(3)
    expect(encodeLiquidityOrder(exit)[0]).toBe(2)
    expect(decodeLiquidityOrder(bytes)).toEqual(cashOrder)
    expect(() => encodeLiquidityOrder({ ...cashOrder, kind: 'deposit', amount: 500n })).toThrow(/cash-only/)
    expect(() => quoteLiquidityOrder(policy, initial, cashOrder, owner)).toThrow(/elastic/)
  })

  it('lets an explicit partial exit use cash while a wager is jammed, preserving the signed minimum', () => {
    const bank = { ...initial, activeCount: 1, navSats: 80_000n }
    const deposit = { ...exit, kind: 'deposit' as const, amount: 1000n }
    expect(() => quoteElasticLiquidityOrder(policy, bank, deposit, { value: 1330n, shares: 0n })).toThrow(/parked/)
    expect(() => quoteElasticLiquidityOrder(policy, bank, exit, owner)).toThrow(/parked/)
    const order = { ...exit, cashOnly: true as const, minimum: 7940n }
    expect(quoteElasticLiquidityOrder(policy, bank, order, owner)).toEqual({
      nextNavSats: 72_060n, nextSupply: 90_000_000_000n, feeSats: 60n, memberSats: 8270n, memberShares: 90_000_000_000n,
    })
    expect(() => quoteElasticLiquidityOrder(policy, bank, { ...order, minimum: 7941n }, owner)).toThrow(/minimum/)
    expect(() => quoteElasticLiquidityOrder(policy, bank, { ...order, amount: bank.supply }, owner)).toThrow(/outstanding/)
    expect(quoteElasticLiquidityOrder(policy, initial, order, owner).memberSats).toBe(10_255n)
  })

  it('returns all cash without a fee only for full-price retirement, even at the aggregate cap', () => {
    const bank = { ...initial, navSats: 5_000_000n }
    const full = { ...exit, amount: bank.supply, minimum: bank.navSats }
    expect(quoteElasticLiquidityOrder(policy, bank, decodeLiquidityOrder(encodeLiquidityOrder(full)), owner)).toEqual({
      nextNavSats: 0n, nextSupply: 0n, feeSats: 0n, memberSats: 5_000_330n, memberShares: 0n,
    })
    expect(() => quoteElasticLiquidityOrder(policy, bank, { ...full, cashOnly: true }, owner)).toThrow(/outstanding/)
    expect(() => quoteElasticLiquidityOrder(policy, { ...initial, activeCount: 1 }, full, owner)).toThrow(/parked/)
  })
})

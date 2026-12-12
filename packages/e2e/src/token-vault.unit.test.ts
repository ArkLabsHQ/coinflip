import { quoteVaultDeposit, quoteVaultWithdrawal, validateTokenVaultFees } from 'arkade-coinflip'

describe('tokenized vault share quotes', () => {
  it('retains the rounded deposit fee and floors the share mint', () => {
    expect(quoteVaultDeposit(10_001n, 100_000n, 1_003n, 150)).toEqual({
      feeSats: 16n, mintedShares: 9_869n, nextSupply: 109_869n, nextNavSats: 11_004n,
    })
  })

  it('charges a rounded fee against the floored gross payout', () => {
    expect(quoteVaultWithdrawal(10_013n, 100_000n, 9997n, 123)).toEqual({
      feeSats: 13n, grossSats: 1000n, payoutSats: 987n, nextSupply: 90_003n, nextNavSats: 9_026n,
    })
  })

  it('pays every remaining sat of NAV on the final share burn', () => {
    expect(quoteVaultWithdrawal(10_013n, 100_000n, 100_000n, 1000)).toEqual({
      feeSats: 0n, grossSats: 10_013n, payoutSats: 10_013n, nextSupply: 0n, nextNavSats: 0n,
    })
  })

  it('does not dilute current LPs on admission or lose value from partial redemptions', () => {
    for (const fee of [0, 1, 150, 1000]) {
      const nav = 80_030n, supply = 51_033_000n
      const deposit = quoteVaultDeposit(nav, supply, 10_001n, fee)
      expect(deposit.nextNavSats * supply).toBeGreaterThanOrEqual(nav * deposit.nextSupply)
      const paid = quoteVaultWithdrawal(deposit.nextNavSats, deposit.nextSupply, deposit.mintedShares, fee)
      expect(paid.payoutSats).toBeLessThanOrEqual(10_001n)
      expect(paid.nextNavSats).toBeGreaterThanOrEqual(nav)
    }
  })

  it('supports zero-fee legacy quotes and rounded dust cases', () => {
    expect(quoteVaultDeposit(10n, 10n, 1n).mintedShares).toBe(1n)
    expect(quoteVaultWithdrawal(10n, 10n, 1n).payoutSats).toBe(1n)
    expect(quoteVaultDeposit(10n, 10n, 1n, 1).mintedShares).toBe(0n)
    expect(quoteVaultWithdrawal(10n, 10n, 1n, 1).payoutSats).toBe(0n)
  })

  it('rejects invalid policies, overburns, and retired or insolvent quotes', () => {
    expect(() => validateTokenVaultFees({ depositFeeBps: 1.5, withdrawalFeeBps: 0 })).toThrow()
    expect(() => validateTokenVaultFees({ depositFeeBps: 0, withdrawalFeeBps: 1001 })).toThrow()
    expect(() => quoteVaultDeposit(10n, 0n, 1n, 1)).toThrow()
    expect(() => quoteVaultWithdrawal(0n, 10n, 1n, 1)).toThrow()
    expect(() => quoteVaultWithdrawal(10n, 10n, 11n, 1)).toThrow()
  })
})

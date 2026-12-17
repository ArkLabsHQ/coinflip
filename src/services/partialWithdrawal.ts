import { quoteElasticPartialFill } from '@arkade-os/spellbook/elastic-vault'
import { POOL_RESERVE_SATS } from 'arkade-coinflip/dist/pool-protocol.js'
import type { TableStatus } from './beaconMarket'

// Quote only. The wallet generates a fresh nonce, expiry and owned payout when signing.
const unsigned = { payout: new Uint8Array(32), nonce: new Uint8Array(16), expires: 0xffffffff }

export function previewPartialWithdrawal(market: TableStatus, requested: bigint, held: bigint, fullNet: bigint) {
  if (!market.partialFillReady || market.receiptVault?.beacon.partialFill !== 1 || !market.games ||
      !market.bankCashSats || !market.activeCount || fullNet <= 0n) return
  const { supply, activeCount, depositFeeBps, withdrawalFeeBps } = market
  try {
    const fill = quoteElasticPartialFill(
      { depositFeeBps, withdrawalFeeBps },
      { navSats: BigInt(market.bankCashSats), supply, activeCount },
      market.games.map(slot => ({ navSats: BigInt(slot.navSats) })),
      { ...unsigned, kind: 'withdraw', partialFill: true, amount: requested, minimum: 1n },
      { value: POOL_RESERVE_SATS, shares: held },
    )
    if (fill.totalNavSats !== BigInt(market.navSats)) return
    const { burnShares, memberShares, feeSats } = fill
    const outcome = fill.memberSats - POOL_RESERVE_SATS
    // Rounding and the final burn's fee waiver can make fullNet too high for the current fill.
    const cap = outcome * requested / burnShares
    const minimum = cap < fullNet ? cap : fullNet
    const fillMinimum = (minimum * burnShares + requested - 1n) / requested
    return { fee: feeSats, outcome, burnShares, returnedShares: memberShares, minimum, fillMinimum }
  } catch {
    return undefined
  }
}

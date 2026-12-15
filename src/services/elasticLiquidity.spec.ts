import { expect, it, vi } from 'vitest'
import type { Wallet, arkade } from '@arkade-os/sdk'
import { poolInputPolicy, type PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'
import { liquidityWindowSeconds, vaultLiquidityCoins } from './beaconLiquidity'

it('allows time for four merges and checks LP input lifetime against that same deadline', async () => {
  const client = { serverExitDelay: 1024n } as arkade.Arkade
  const elastic = { shareAssetId: 'shares', beacon: { elasticDirect: 1 } } as PoolGameDescriptor
  const paired = { ...elastic, beacon: { pairedDirect: 1 } } as PoolGameDescriptor
  expect(liquidityWindowSeconds(paired)).toBe(30)
  expect(liquidityWindowSeconds(elastic)).toBe(120)
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    const expiresAt = new Date(now + (poolInputPolicy(client).minTTL + 150) * 1000)
    const coins = [{ expiresAt, value: 5000 }, { expiresAt, value: 330, assets: [{ assetId: 'shares', amount: 10n }] }]
    const wallet = { getSpendableVtxos: async () => coins } as unknown as Wallet
    const short = await vaultLiquidityCoins(wallet, client, paired)
    expect(short.plainCoins).toEqual([coins[0]])
    expect(short.shareCoins).toEqual([coins[1]])
    const long = await vaultLiquidityCoins(wallet, client, elastic)
    expect(long.renewable).toEqual([coins[0]])
    expect(long.agingShareCoins).toEqual([coins[1]])
    expect(long.shareCoins).toHaveLength(0)
  } finally { clock.mockRestore() }
})

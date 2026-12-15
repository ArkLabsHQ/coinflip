import { expect, it, vi } from 'vitest'
import type { Wallet, arkade } from '@arkade-os/sdk'
import { poolInputPolicy, type PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'
import { LIQUIDITY_WINDOW_SECONDS, savedLiquidityStages, vaultLiquidityCoins } from './beaconLiquidity'
import { operator, shareAssets } from './mutinynet.json'

it('restores holds only for this wallet and the pinned Elastic treasury, including withdrawal change', () => {
  const context = { publicKey: 'aa'.repeat(32), network: 'mutinynet', operatorUrl: operator }
  const control = shareAssets.elastic.slice(0, 64) + '0000'
  const prefix = 'coinflip:beacon-liquidity:v1:mutinynet:'
  const key = prefix + control + ':' + context.publicKey
  const foreign = prefix + '00'.repeat(34) + ':' + context.publicKey
  const otherOwner = prefix + control + ':' + 'ab'.repeat(32)
  const stage = { arkTxid: '11'.repeat(32), inputOutpoints: [{ txid: '22'.repeat(32), vout: 0 }] }
  const cashRelease = { arkTxid: '33'.repeat(32), inputOutpoints: [{ txid: '44'.repeat(32), vout: 1 }] }
  try {
    localStorage.setItem(foreign, 'unrelated')
    localStorage.setItem(otherOwner, 'unrelated')
    expect(savedLiquidityStages(context)).toEqual([])
    localStorage.setItem(key, JSON.stringify({ version: 2, stage, cashRelease }))
    expect(savedLiquidityStages(context)).toEqual([{ key, stage }, { key, stage: cashRelease }])
    localStorage.setItem(key, JSON.stringify({ version: 99, stage }))
    expect(() => savedLiquidityStages(context)).toThrow('Invalid saved liquidity request')
  } finally {
    for (const id of [key, foreign, otherOwner]) localStorage.removeItem(id)
  }
})

it('allows time for four merges and checks LP input lifetime against that same deadline', async () => {
  const client = { serverExitDelay: 1024n } as arkade.Arkade
  const elastic = { shareAssetId: 'shares', beacon: { elasticDirect: 1 } } as PoolGameDescriptor
  expect(LIQUIDITY_WINDOW_SECONDS).toBe(120)
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    const expiresAt = new Date(now + (poolInputPolicy(client).minTTL + 150) * 1000)
    const coins = [{ expiresAt, value: 5000 }, { expiresAt, value: 330, assets: [{ assetId: 'shares', amount: 10n }] }]
    const wallet = { getSpendableVtxos: async () => coins } as unknown as Wallet
    const long = await vaultLiquidityCoins(wallet, client, elastic)
    expect(long.renewable).toEqual([coins[0]])
    expect(long.agingShareCoins).toEqual([coins[1]])
    expect(long.shareCoins).toHaveLength(0)
    expiresAt.setTime(now + (poolInputPolicy(client).minTTL + 180) * 1000)
    const fresh = await vaultLiquidityCoins(wallet, client, elastic)
    expect(fresh.plainCoins).toEqual([coins[0]])
    expect(fresh.shareCoins).toEqual([coins[1]])
  } finally { clock.mockRestore() }
})

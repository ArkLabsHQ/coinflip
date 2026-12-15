import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp } from 'vue'
import type { Wallet } from '@arkade-os/sdk'
import policy from '@/services/mutinynet.json'
import WalletPositions from './WalletPositions.vue'

const mocks = vi.hoisted(() => {
  vi.stubGlobal('location', { hostname: 'coinflip.mutinynet.arkade.sh', pathname: '/' })
  return { coins: vi.fn(), pending: vi.fn(), verify: vi.fn(), lots: vi.fn() }
})
vi.mock('@arkade-os/sdk', () => ({ arkade: { Arkade: { connect: async () => ({ dispose() {} }) } } }))
vi.mock('@/services/beaconLiquidity', () => ({
  spendablePoolCoins: mocks.coins, pendingVaultLiquidity: mocks.pending, vaultLiquidityCoins: mocks.lots,
}))
vi.mock('arkade-coinflip/dist/pool-game-vault.js', () => ({
  createPoolGameVault: vi.fn(), verifyPoolBootstrap: mocks.verify, readPairedPoolSnapshots: async () => [undefined, undefined],
}))

const wallet = { network: { name: 'mutinynet' }, arkProvider: { serverUrl: policy.operator } } as unknown as Wallet
const host = document.createElement('div')
const request = vi.fn<typeof fetch>()
const paired = { network: 'mutinynet', operatorUrl: policy.operator, bootstrapTxid: policy.activations.paired,
  shareAssetId: policy.shareAssets.paired, beacon: { games: 2, pairedDirect: 1 } }
let app: ReturnType<typeof createApp>

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', request)
  mocks.coins.mockResolvedValue([{ assets: [{ assetId: 'aa'.repeat(34), amount: 1n }] }])
  mocks.pending.mockResolvedValue(false)
  app = createApp(WalletPositions, { wallet })
})
afterEach(() => {
  app.unmount()
  vi.unstubAllGlobals()
})

it('shows only Elastic without probing archive or treasury APIs for unrelated assets', async () => {
  app.mount(host)
  await vi.waitFor(() => expect(host.textContent).toContain('You don’t hold any shares'))
  expect(Array.from(host.querySelectorAll('a'), a => a.getAttribute('href'))).toEqual(['/pool'])
  expect(host.textContent).toContain('Elastic pool')
  expect(request).not.toHaveBeenCalled()
})

it('opens a withdrawal-only route for verified Direct holdings, without pricing unrelated vaults', async () => {
  const lot = { txid: '22'.repeat(32), vout: 0, value: 330, assets: [{ assetId: paired.shareAssetId, amount: 5000000n }] }
  mocks.coins.mockResolvedValue([lot])
  mocks.lots.mockResolvedValue({ shareCoins: [lot], agingShareCoins: [] })
  request.mockResolvedValue(Response.json({ descriptor: paired }))
  app.mount(host)
  await vi.waitFor(() => expect(host.querySelector('[data-position="paired"] dl')).toBeTruthy())
  expect(host.querySelector('a[href="/lanes/paired/pool"]')?.textContent).toContain('Withdraw')
  expect(host.textContent).toContain('Withdrawals only')
  expect(request).toHaveBeenCalledExactlyOnceWith('/lanes/paired/api/beacon', expect.anything())
  expect(mocks.verify).toHaveBeenCalledOnce()
})

it('keeps recovery reachable after a transfer has locked the final spendable share lot', async () => {
  mocks.coins.mockResolvedValue([])
  mocks.pending.mockResolvedValue(true)
  app.mount(host)
  await vi.waitFor(() => expect(host.querySelector('a[href="/lanes/paired/pool"]')?.textContent).toContain('Resume transfer'))
  expect(mocks.pending).toHaveBeenCalledWith(wallet, {
    network: 'mutinynet', controlAssetId: paired.shareAssetId.slice(0, 64) + '0000',
  })
  expect(request).not.toHaveBeenCalled()
})

it('does not value Elastic holdings from a response reporting the retired asset', async () => {
  mocks.coins.mockResolvedValue([{ assets: [{ assetId: policy.shareAssets.elastic, amount: 1n }] }])
  request.mockResolvedValue(Response.json({ descriptor: { ...paired, bootstrapTxid: policy.activations.elastic,
    beacon: { ...paired.beacon, elasticDirect: 1 } } }))
  app.mount(host)
  await vi.waitFor(() => expect(host.textContent).toContain('Couldn’t check your shares'))
  expect(host.querySelector('[data-position="paired"]')).toBeNull()
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/beacon', expect.anything())
  expect(mocks.verify).not.toHaveBeenCalled()
})

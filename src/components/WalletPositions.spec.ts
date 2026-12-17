import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp } from 'vue'
import type { Wallet } from '@arkade-os/sdk'
import policy from '@/services/mutinynet.json'
import { MUTINYNET_PARTIAL_FILL } from '@/services/mutinynet'
import WalletPositions from './WalletPositions.vue'

const mocks = vi.hoisted(() => {
  vi.stubGlobal('location', { hostname: 'coinflip.mutinynet.arkade.sh', pathname: '/' })
  return { coins: vi.fn(), verify: vi.fn(), lots: vi.fn() }
})
vi.mock('@arkade-os/sdk', () => ({ arkade: { Arkade: { connect: async () => ({ dispose() {} }) } } }))
vi.mock('@/services/beaconLiquidity', () => ({
  spendablePoolCoins: mocks.coins, vaultLiquidityCoins: mocks.lots,
}))
vi.mock('arkade-coinflip/dist/pool-game-vault.js', () => ({
  createPoolGameVault: vi.fn(), verifyPoolBootstrap: mocks.verify, readElasticPoolSnapshots: async () => [],
}))

const wallet = { network: { name: 'mutinynet' }, arkProvider: { serverUrl: policy.operator } } as unknown as Wallet
const host = document.createElement('div')
const request = vi.fn<typeof fetch>()
const descriptor = { network: 'mutinynet', operatorUrl: policy.operator, bootstrapTxid: policy.activations.elastic,
  controlAssetId: policy.shareAssets.elastic.slice(0, 64) + '0000', shareAssetId: policy.shareAssets.elastic,
  beacon: { games: 2, elasticDirect: 1, partialFill: MUTINYNET_PARTIAL_FILL } }
let app: ReturnType<typeof createApp>

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', request)
  mocks.coins.mockResolvedValue([{ assets: [{ assetId: 'aa'.repeat(34), amount: 1n }] }])
  app = createApp(WalletPositions, { wallet })
})
afterEach(() => {
  app.unmount()
  vi.unstubAllGlobals()
})

it('links to the Elastic pool without probing APIs for unrelated assets', async () => {
  app.mount(host)
  await vi.waitFor(() => expect(host.textContent).toContain('You don’t hold any shares'))
  expect(Array.from(host.querySelectorAll('a'), a => a.getAttribute('href'))).toEqual(['/pool'])
  expect(host.textContent).toContain('Elastic pool')
  expect(request).not.toHaveBeenCalled()
})

it('shows verified Elastic shares even when pricing is unavailable', async () => {
  const lot = { txid: '22'.repeat(32), vout: 0, value: 330, assets: [{ assetId: descriptor.shareAssetId, amount: 5000000n }] }
  mocks.coins.mockResolvedValue([lot])
  mocks.lots.mockResolvedValue({ shareCoins: [lot], agingShareCoins: [] })
  request.mockResolvedValue(Response.json({ descriptor }))
  app.mount(host)
  await vi.waitFor(() => expect(host.querySelector('[data-position="elastic"] dl')).toBeTruthy())
  expect(host.querySelector('a[href="/pool"]')?.textContent).toContain('Manage')
  expect(host.textContent).toContain('Withdrawal value is unavailable')
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/beacon', expect.anything())
  expect(mocks.verify).toHaveBeenCalledOnce()
})

it('does not value Elastic holdings from a response reporting a different asset', async () => {
  mocks.coins.mockResolvedValue([{ assets: [{ assetId: policy.shareAssets.elastic, amount: 1n }] }])
  request.mockResolvedValue(Response.json({ descriptor: { ...descriptor, shareAssetId: 'aa'.repeat(34) } }))
  app.mount(host)
  await vi.waitFor(() => expect(host.textContent).toContain('Couldn’t check your shares'))
  expect(host.querySelector('dl')).toBeNull()
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/beacon', expect.anything())
  expect(mocks.verify).not.toHaveBeenCalled()
})

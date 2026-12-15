import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, shallowRef } from 'vue'
import type { Wallet } from '@arkade-os/sdk'
import { useWalletPositions } from './useWalletPositions'

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  createPoolGameVault: vi.fn(),
  verifyPoolBootstrap: vi.fn(),
  readElasticPoolSnapshots: vi.fn(),
  spendablePoolCoins: vi.fn(),
  vaultLiquidityCoins: vi.fn(),
  requestPositionCosts: vi.fn<typeof import('@/services/poolCheck').requestPositionCosts>(),
}))
vi.mock('@arkade-os/sdk', () => ({ arkade: { Arkade: { connect: mocks.connect } } }))
vi.mock('arkade-coinflip/dist/pool-game-vault.js', () => ({
  createPoolGameVault: mocks.createPoolGameVault,
  verifyPoolBootstrap: mocks.verifyPoolBootstrap,
  readElasticPoolSnapshots: mocks.readElasticPoolSnapshots,
}))
vi.mock('@/services/beaconLiquidity', () => ({
  spendablePoolCoins: mocks.spendablePoolCoins, vaultLiquidityCoins: mocks.vaultLiquidityCoins,
}))
vi.mock('@/services/poolCheck', () => ({ requestPositionCosts: mocks.requestPositionCosts }))

const operator = 'http://127.0.0.1:46820'
const genesis = '2a'.repeat(32)
const descriptor = { network: 'regtest', operatorUrl: operator, controlAssetId: genesis + '0000', shareAssetId: genesis + '0100',
  beacon: { games: 2, withdrawalFeeBps: 75, directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1 } }
const bank = { outpoint: { txid: 'cc'.repeat(32), vout: 0 }, navSats: '1000', supply: '100', phase: 'idle', activeCount: 3 }
const games = [100, 0, 100, 300].map((cash, i) => ({ ...bank, supply: '1',
  outpoint: { txid: (i + 1).toString().repeat(64), vout: 1 }, navSats: String(cash) }))
const coin = (size: bigint, prefix = 'aa', value = 330) => ({
  txid: prefix.repeat(32), vout: 1, assets: [{ assetId: descriptor.shareAssetId, amount: size }], value,
})
const indexer = {}
let scope = effectScope()
const fetchPool = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
const cancel = vi.fn()

function sdkWallet(): Wallet {
  return { network: { name: 'regtest' }, arkProvider: { serverUrl: operator }, indexerProvider: indexer } as unknown as Wallet
}

function mount(connected = true) {
  const wallet = shallowRef<Wallet | null>(connected ? sdkWallet() : null)
  return { ...scope.run(() => useWalletPositions(wallet))!, wallet }
}

beforeEach(() => {
  scope = effectScope()
  vi.resetAllMocks()
  vi.stubGlobal('fetch', fetchPool)
  fetchPool.mockImplementation(async url => url === '/api/beacon'
    ? Response.json({ descriptor, snapshot: { navSats: '999999' } })
    : new Response(null, { status: 404 }))
  mocks.connect.mockResolvedValue({ dispose: vi.fn() })
  mocks.spendablePoolCoins.mockResolvedValue([coin(50n)])
  mocks.verifyPoolBootstrap.mockResolvedValue(undefined)
  mocks.readElasticPoolSnapshots.mockResolvedValue([bank, ...games])
  mocks.vaultLiquidityCoins.mockImplementation(async (_wallet, _client, _descriptor, readCoins) => ({
    shareCoins: await readCoins(), agingShareCoins: [],
  }))
  mocks.requestPositionCosts.mockImplementation(() => cancel)
})

afterEach(() => {
  scope.stop()
  vi.unstubAllGlobals()
})

describe('Wallet pool positions', () => {
  it('skips all vault and proof lookups for an asset-free wallet', async () => {
    mocks.spendablePoolCoins.mockResolvedValue([{ value: 1000 }])
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    expect(view.position.value).toBeUndefined()
    expect(fetchPool).not.toHaveBeenCalled()
    expect(mocks.connect).not.toHaveBeenCalled()
    expect(mocks.verifyPoolBootstrap).not.toHaveBeenCalled()
    expect(mocks.requestPositionCosts).not.toHaveBeenCalled()
  })

  it('does not present a failed coin sync as zero holdings', async () => {
    mocks.spendablePoolCoins.mockRejectedValue(new Error('offline'))
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('error'))
    expect(view.position.value).toBeUndefined()
  })

  it('uses the treasury supply, all indexed game equity and verified acquisition cost', async () => {
    const view = mount(false)
    expect(fetchPool).not.toHaveBeenCalled()
    view.wallet.value = sdkWallet()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    expect(fetchPool).toHaveBeenCalledExactlyOnceWith('/api/beacon', expect.anything())
    expect(mocks.verifyPoolBootstrap).toHaveBeenCalledOnce()
    expect(mocks.connect).toHaveBeenCalledOnce()
    expect(mocks.spendablePoolCoins).toHaveBeenCalledOnce()
    expect(view.position.value).toEqual({ shareUnits: 50n, heldSats: 330n, netSats: 744n, returnStatus: 'checking' })
    expect(mocks.requestPositionCosts).toHaveBeenCalledExactlyOnceWith({ descriptor, snapshot: bank, gameSnapshots: games }, [
      { txid: 'aa'.repeat(32), vout: 1, shares: 50n, ready: true, value: 330 },
    ], expect.any(Function))
    mocks.requestPositionCosts.mock.calls[0][2]([701n])
    expect(view.position.value).toMatchObject({ netSats: 744n, costSats: 701n, pnlSats: 43n, returnStatus: 'known' })
    await view.refresh()
    expect(mocks.connect).toHaveBeenCalledTimes(2)
    expect(mocks.spendablePoolCoins).toHaveBeenCalledTimes(2)
    mocks.requestPositionCosts.mock.calls[1][2]([800n])
    expect(view.position.value).toMatchObject({ pnlSats: -56n })
  })

  it.each(['missing', 'offline'])('shows verified shares without a price when a head is %s', async reason => {
    if (reason === 'missing') mocks.readElasticPoolSnapshots.mockResolvedValue([bank, ...games.slice(0, 3)])
    else mocks.readElasticPoolSnapshots.mockRejectedValue(new Error('Indexer offline'))
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    expect(view.position.value).toMatchObject({ shareUnits: 50n, netSats: undefined, returnStatus: 'unknown' })
    expect(mocks.requestPositionCosts).not.toHaveBeenCalled()
  })

  it('withholds cost and P&L when one acquisition is untraceable', async () => {
    mocks.vaultLiquidityCoins.mockResolvedValue({ shareCoins: [coin(50n)], agingShareCoins: [coin(25n, 'bb', 572)] })
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    const [, lots, callback] = mocks.requestPositionCosts.mock.calls[0]
    expect(lots.map(lot => lot.txid)).toEqual(['aa'.repeat(32), 'bb'.repeat(32)])
    callback([401n, undefined])
    expect(view.position.value).toMatchObject({ shareUnits: 75n, heldSats: 902n, returnStatus: 'unknown' })
    expect(view.position.value?.costSats).toBeUndefined()
    expect(view.position.value?.pnlSats).toBeUndefined()
  })

  it('withholds the held sats total if a lot has no value and still reports its share value', async () => {
    mocks.vaultLiquidityCoins.mockResolvedValue({
      shareCoins: [coin(25n), { ...coin(25n, 'bb'), value: undefined }], agingShareCoins: [],
    })
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    expect(view.position.value?.shareUnits).toBe(50n)
    expect(view.position.value?.heldSats).toBeUndefined()
    expect(view.position.value?.netSats).toBeGreaterThan(0n)
  })

  it('rejects a pool descriptor that points to another operator', async () => {
    fetchPool.mockResolvedValueOnce(Response.json({ descriptor: { ...descriptor, operatorUrl: 'https://other.invalid' } }))
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('error'))
    expect(view.position.value).toBeUndefined()
    expect(mocks.connect).not.toHaveBeenCalled()
  })

  it('cancels the worker and discards late results when the wallet changes or disconnects', async () => {
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    const stale = mocks.requestPositionCosts.mock.calls[0][2]
    view.wallet.value = sdkWallet()
    expect(cancel).toHaveBeenCalledOnce()
    expect(view.position.value).toBeUndefined()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    stale([1n])
    expect(view.position.value?.pnlSats).toBeUndefined()
    view.wallet.value = null
    expect(view.status.value).toBe('idle')
    expect(view.position.value).toBeUndefined()
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it('invalidates a quote if the head changes', async () => {
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    expect(view.position.value?.netSats).toBe(744n)
    mocks.requestPositionCosts.mock.calls[0][2]('changed')
    expect(view.position.value).toMatchObject({ shareUnits: 50n, returnStatus: 'unknown' })
    expect(view.position.value?.netSats).toBeUndefined()
    expect(view.position.value?.pnlSats).toBeUndefined()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, ref, shallowRef } from 'vue'
import type { Wallet } from '@arkade-os/sdk'
import { useWalletPositions } from './useWalletPositions'

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  createPoolGameVault: vi.fn(),
  verifyPoolBootstrap: vi.fn(),
  readPoolSnapshot: vi.fn(),
  readPairedPoolSnapshots: vi.fn(),
  readElasticPoolSnapshots: vi.fn(),
  spendablePoolCoins: vi.fn(),
  vaultLiquidityCoins: vi.fn(),
  requestPositionCosts: vi.fn<typeof import('@/services/poolCheck').requestPositionCosts>(),
}))
vi.mock('@arkade-os/sdk', () => ({ arkade: { Arkade: { connect: mocks.connect } } }))
vi.mock('arkade-coinflip/dist/pool-game-vault.js', () => ({
  createPoolGameVault: mocks.createPoolGameVault,
  verifyPoolBootstrap: mocks.verifyPoolBootstrap,
  readPoolSnapshot: mocks.readPoolSnapshot,
  readPairedPoolSnapshots: mocks.readPairedPoolSnapshots,
  readElasticPoolSnapshots: mocks.readElasticPoolSnapshots,
}))
vi.mock('@/services/beaconLiquidity', () => ({
  spendablePoolCoins: mocks.spendablePoolCoins, vaultLiquidityCoins: mocks.vaultLiquidityCoins,
}))
vi.mock('@/services/poolCheck', () => ({ requestPositionCosts: mocks.requestPositionCosts }))

const operator = 'http://127.0.0.1:46820'
const main = { network: 'regtest', operatorUrl: operator, beacon: { games: 2, withdrawalFeeBps: 75 }, shareAssetId: 'main' }
const north = { ...main, shareAssetId: 'north' }
const snapshot = { outpoint: { txid: 'cc'.repeat(32), vout: 0 }, navSats: '1000', supply: '100' }
const coin = (size: bigint, prefix = 'aa', value = 330) => ({ txid: prefix.repeat(32), vout: 1, assets: [{ amount: size }], value })
const indexer = {}
let scope = effectScope()
const fetchPool = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
const cancel = vi.fn()

function sdkWallet(): Wallet {
  return { network: { name: 'regtest' }, arkProvider: { serverUrl: operator }, indexerProvider: indexer } as unknown as Wallet
}

function mount(open = true) {
  const wallet = shallowRef<Wallet | null>(sdkWallet())
  const enabled = ref(open)
  return { ...scope.run(() => useWalletPositions(wallet, enabled))!, wallet, enabled }
}

beforeEach(() => {
  scope = effectScope()
  vi.resetAllMocks()
  vi.stubGlobal('fetch', fetchPool)
  fetchPool.mockImplementation(async url => {
    if (url === '/api/lanes') return Response.json({ lanes: ['primary', 'north', 'north'] })
    if (url === '/api/beacon') return Response.json({ descriptor: main, snapshot: { navSats: '999999' } })
    if (url === '/lanes/north/api/beacon') return Response.json({ descriptor: north })
    return new Response(null, { status: 404 })
  })
  mocks.connect.mockResolvedValue({ dispose: vi.fn() })
  mocks.spendablePoolCoins.mockResolvedValue([coin(50n)])
  mocks.verifyPoolBootstrap.mockResolvedValue(undefined)
  mocks.readPoolSnapshot.mockResolvedValue(snapshot)
  mocks.vaultLiquidityCoins.mockImplementation(async (_wallet, _client, descriptor, readCoins) => {
    await readCoins()
    return { shareCoins: descriptor.shareAssetId === 'main' ? [coin(50n)] : [], agingShareCoins: [] }
  })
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
    expect(view.positions.value.map(p => p.state)).toEqual(['empty', 'empty'])
    expect(fetchPool).toHaveBeenCalledExactlyOnceWith('/api/lanes', expect.anything())
    expect(mocks.connect).not.toHaveBeenCalled()
    expect(mocks.verifyPoolBootstrap).not.toHaveBeenCalled()
    expect(mocks.requestPositionCosts).not.toHaveBeenCalled()
  })

  it('does not present a failed coin sync as zero holdings', async () => {
    mocks.spendablePoolCoins.mockRejectedValue(new Error('offline'))
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('error'))
    expect(view.positions.value.map(p => p.state)).toEqual(['unavailable', 'unavailable'])
  })

  it('loads by lane only while enabled and uses indexed proceeds and verified acquisition cost', async () => {
    const view = mount(false)
    expect(fetchPool).not.toHaveBeenCalled()
    view.enabled.value = true
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    expect(fetchPool.mock.calls.map(([url]) => url)).toEqual(['/api/lanes', '/api/beacon', '/lanes/north/api/beacon'])
    expect(mocks.verifyPoolBootstrap).toHaveBeenCalledTimes(2)
    expect(mocks.connect).toHaveBeenCalledOnce()
    expect(mocks.spendablePoolCoins).toHaveBeenCalledOnce()
    expect(view.positions.value).toEqual([
      { id: 'primary', name: 'Main', href: '/pool', state: 'held', shareUnits: 50n, heldSats: 330n, netSats: 496n, returnStatus: 'checking' },
      { id: 'north', name: 'North', href: '/lanes/north/pool', state: 'empty', shareUnits: 0n },
    ])
    expect(mocks.requestPositionCosts).toHaveBeenCalledExactlyOnceWith({ descriptor: main, snapshot }, [
      { txid: 'aa'.repeat(32), vout: 1, shares: 50n, ready: true, value: 330 },
    ], expect.any(Function))
    mocks.requestPositionCosts.mock.calls[0][2]([501n])
    expect(view.positions.value[0]).toMatchObject({ heldSats: 330n, netSats: 496n, costSats: 501n, pnlSats: -5n, returnStatus: 'known' })
    await view.refresh()
    expect(mocks.connect).toHaveBeenCalledTimes(2)
    expect(mocks.spendablePoolCoins).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])('uses one bank supply and all indexed game equity for an elastic position (complete %s)', async complete => {
    const genesis = '2a'.repeat(32)
    const descriptor = { ...main, controlAssetId: genesis + '0000', shareAssetId: genesis + '0100',
      beacon: { ...main.beacon, directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1 } }
    const bank = { ...snapshot, phase: 'idle', activeCount: 3 }
    const games = [100, 0, 100, 300].map((cash, i) => ({ ...snapshot, phase: 'idle', supply: '1',
      outpoint: { txid: (i + 1).toString().repeat(64), vout: 1 }, navSats: String(cash) }))
    fetchPool.mockImplementation(async url => url === '/api/lanes' ? Response.json({ lanes: ['primary'] })
      : Response.json({ descriptor, snapshot: { navSats: '999999' } }))
    mocks.vaultLiquidityCoins.mockResolvedValue({ shareCoins: [coin(50n)], agingShareCoins: [] })
    mocks.readElasticPoolSnapshots.mockResolvedValue([bank, ...games.slice(0, complete ? 4 : 3)])
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    expect(view.positions.value).toHaveLength(1)
    expect(view.positions.value[0]).toMatchObject({ state: 'held', shareUnits: 50n, netSats: complete ? 744n : undefined })
    if (complete) {
      expect(mocks.requestPositionCosts).toHaveBeenCalledExactlyOnceWith({ descriptor, snapshot: bank, gameSnapshots: games },
        expect.any(Array), expect.any(Function))
      mocks.requestPositionCosts.mock.calls[0][2]([701n])
      expect(view.positions.value[0]).toMatchObject({ pnlSats: 43n, returnStatus: 'known' })
    } else expect(mocks.requestPositionCosts).not.toHaveBeenCalled()
    expect(mocks.readPairedPoolSnapshots).not.toHaveBeenCalled()
  })

  it.each([true, false])('prices a shared token once from both indexed vaults (matching supply %s)', async complete => {
    const genesis = '2a'.repeat(32)
    const descriptor = { ...main, controlAssetId: genesis + '0000', shareAssetId: genesis + '0100',
      beacon: { ...main.beacon, directAdmission: 1, pairedDirect: 1 } }
    const peerSnapshot = { ...snapshot, outpoint: { txid: 'dd'.repeat(32), vout: 2 },
      supply: complete ? snapshot.supply : '101', navSats: '500' }
    fetchPool.mockImplementation(async url => url === '/api/lanes'
      ? Response.json({ lanes: ['primary'] }) : Response.json({ descriptor }))
    mocks.vaultLiquidityCoins.mockResolvedValue({ shareCoins: [coin(50n)], agingShareCoins: [] })
    mocks.readPairedPoolSnapshots.mockResolvedValue([snapshot, peerSnapshot])
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    expect(view.positions.value).toHaveLength(1)
    expect(view.positions.value[0]).toMatchObject({
      state: 'held', shareUnits: 50n, netSats: complete ? 744n : undefined,
    })
    if (complete) {
      expect(mocks.requestPositionCosts).toHaveBeenCalledExactlyOnceWith({ descriptor, snapshot, peerSnapshot },
        expect.any(Array), expect.any(Function))
      mocks.requestPositionCosts.mock.calls[0][2]([701n])
      expect(view.positions.value[0]).toMatchObject({ pnlSats: 43n, returnStatus: 'known' })
    } else {
      expect(mocks.requestPositionCosts).not.toHaveBeenCalled()
    }
  })

  it('checks both holdings and withholds total cost and P&L when one acquisition is untraceable', async () => {
    mocks.vaultLiquidityCoins.mockImplementation(async (_wallet, _client, descriptor) => ({
      shareCoins: descriptor.shareAssetId === 'main' ? [coin(50n)] : [coin(25n, 'dd')],
      agingShareCoins: descriptor.shareAssetId === 'main' ? [coin(25n, 'bb', 572)] : [],
    }))
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    expect(mocks.requestPositionCosts).toHaveBeenCalledTimes(2)
    for (const [evidence, lots, callback] of mocks.requestPositionCosts.mock.calls) {
      if (evidence.descriptor.shareAssetId === 'main') {
        expect(lots.map(lot => lot.txid)).toEqual(['aa'.repeat(32), 'bb'.repeat(32)])
        callback([401n, undefined])
      } else callback([200n])
    }
    expect(view.positions.value[0]).toMatchObject({ shareUnits: 75n, state: 'held', heldSats: 902n, returnStatus: 'unknown' })
    expect(view.positions.value[0].costSats).toBeUndefined()
    expect(view.positions.value[0].pnlSats).toBeUndefined()
    expect(view.positions.value[1]).toMatchObject({ shareUnits: 25n, netSats: 248n, pnlSats: 48n, returnStatus: 'known' })
  })

  it('withholds the held sats total if a lot has no value and still reports its share value', async () => {
    mocks.vaultLiquidityCoins.mockImplementation(async (_wallet, _client, descriptor) => ({
      shareCoins: descriptor.shareAssetId === 'main' ? [coin(25n), { ...coin(25n, 'bb'), value: undefined }] : [],
      agingShareCoins: [],
    }))
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    expect(view.positions.value[0]).toMatchObject({ state: 'held', shareUnits: 50n })
    expect(view.positions.value[0].heldSats).toBeUndefined()
    expect(view.positions.value[0].netSats).toBeGreaterThan(0n)
  })

  it('keeps unsynced or mismatched lanes unavailable and shows held shares when the head is unavailable', async () => {
    fetchPool.mockImplementation(async url => {
      if (url === '/api/lanes') return Response.json({ lanes: ['primary', 'north', 'east'] })
      if (url === '/api/beacon') return Response.json({ descriptor: main })
      if (url === '/lanes/east/api/beacon') return Response.json({ descriptor: { ...north, operatorUrl: 'https://other.invalid' } })
      return Response.json({ descriptor: north })
    })
    mocks.vaultLiquidityCoins.mockImplementation(async (_wallet, _client, descriptor) => {
      if (descriptor.shareAssetId === 'north') throw new Error('Unconfirmed wallet sync')
      return { shareCoins: [coin(50n)], agingShareCoins: [] }
    })
    mocks.readPoolSnapshot.mockRejectedValue(new Error('Indexer offline'))
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    expect(view.positions.value).toMatchObject([
      { id: 'primary', state: 'held', shareUnits: 50n, returnStatus: 'unknown' },
      { id: 'north', state: 'unavailable' },
      { id: 'east', state: 'unavailable' },
    ])
    expect(view.positions.value[0].netSats).toBeUndefined()
    expect(view.positions.value[1].shareUnits).toBeUndefined()
    expect(mocks.connect).toHaveBeenCalledOnce()
    expect(mocks.requestPositionCosts).not.toHaveBeenCalled()
  })

  it('cancels the worker and discards late results when the wallet changes or the drawer closes', async () => {
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    const stale = mocks.requestPositionCosts.mock.calls[0][2]
    view.wallet.value = sdkWallet()
    expect(cancel).toHaveBeenCalledOnce()
    expect(view.positions.value).toEqual([])
    await vi.waitFor(() => expect(view.status.value).toBe('ready'))
    stale([1n])
    expect(view.positions.value[0].pnlSats).toBeUndefined()
    view.enabled.value = false
    expect(view.status.value).toBe('idle')
    expect(view.positions.value).toEqual([])
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it('keeps the available lane when discovery fails and invalidates a quote if the head changes', async () => {
    fetchPool.mockResolvedValueOnce(new Response(null, { status: 503 }))
    const view = mount()
    await vi.waitFor(() => expect(view.status.value).toBe('error'))
    expect(view.positions.value).toHaveLength(1)
    expect(view.positions.value[0]).toMatchObject({ id: 'primary', state: 'held', netSats: 496n })
    mocks.requestPositionCosts.mock.calls[0][2]('changed')
    expect(view.positions.value[0]).toMatchObject({ id: 'primary', state: 'held', shareUnits: 50n, returnStatus: 'unknown' })
    expect(view.positions.value[0].netSats).toBeUndefined()
    expect(view.positions.value[0].pnlSats).toBeUndefined()
  })
})

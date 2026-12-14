import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activityRevision, checkConnection, disconnect, getSDKWallet, refreshBalance, refreshHistory, walletTable } from './walletRuntime'

const mocks = vi.hoisted(() => ({ create: vi.fn(), restore: vi.fn(), sync: vi.fn(), sdkLoads: 0, tableLoads: 0, read: vi.fn() }))
vi.mock('@/services/beaconTable', () => {
  mocks.tableLoads++
  return { readTable: mocks.read }
})
vi.mock('@arkade-os/sdk', () => {
  mocks.sdkLoads++
  return {
    Wallet: { create: mocks.create },
    SingleKey: { fromHex: vi.fn() },
    RestArkProvider: class {},
    RestIndexerProvider: class {},
    EsploraProvider: class {},
    ESPLORA_URL: { mutinynet: 'https://mempool.mutinynet.arkade.sh/api' },
  }
})
vi.mock('@/services/fundedPoolJournal', () => ({ restorePoolHolds: mocks.restore, reconcilePoolHolds: mocks.sync }))
vi.mock('@/services/walletNetwork', () => ({
  getWalletNetwork: async () => ({ network: 'regtest', operatorUrl: 'http://operator.test', esploraUrl: null }),
  rememberWalletNetwork: () => true,
}))
vi.mock('@/services/swaps', () => ({ initSwaps: vi.fn(async () => {}), destroySwaps: vi.fn(async () => {}) }))

const context = () => ({
  commit: vi.fn(),
  state: { server: 'http://operator.test', status: 'connected', balanceSynced: false, activityHistory: [] },
  rootState: { wallet: { privateKey: 'key', publicKey: 'pubkey' } },
  dispatch: vi.fn(async () => {}),
})
const sdkLoadsOnStartup = mocks.sdkLoads
const tableLoadsOnStartup = mocks.tableLoads
type WalletContext = Parameters<typeof checkConnection>[0]
const wallet = {
  identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(7) },
  getArkadeInfo: vi.fn(async () => ({
    network: 'regtest', signerPubkey: 'operator', dust: 330n,
    unilateralExitDelay: 1024n, boardingExitDelay: 2048n, sessionDuration: 30n,
  })),
  getBalance: vi.fn(),
  getActivityHistory: vi.fn(),
  getContractManager: vi.fn(async () => ({ getSyncState: () => ({ mode: 'online', lastSyncedAt: 1 }) })),
  clearSyncCursor: vi.fn(),
  getVtxoManager: vi.fn(async () => ({ migrateDeprecatedSignerVtxos: async () => {} })),
  getAddress: vi.fn(async () => 'ark'),
  getBoardingAddress: vi.fn(async () => 'onchain'),
  notifyIncomingFunds: vi.fn<(notify: () => void) => Promise<() => void>>(async () => () => undefined),
  settle: vi.fn(async () => 'settled'),
  dispose: vi.fn(async () => {}),
}

beforeEach(() => { vi.clearAllMocks(); wallet.getBalance.mockReset(); localStorage.clear(); mocks.create.mockResolvedValue(wallet) })
afterEach(async () => { await disconnect(); vi.useRealTimers(); vi.restoreAllMocks() })

function startupContext() {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const ctx = context()
  const actions = ctx as unknown as WalletContext
  ctx.commit.mockImplementation((mutation, value) => {
    if (mutation === 'SET_BALANCE_SYNCED') ctx.state.balanceSynced = value
    if (mutation === 'SET_WALLET_BALANCE') actions.state.walletBalance = value
  })
  ctx.dispatch.mockImplementation(async () => { await refreshBalance(actions) })
  return actions
}

describe('Arcade wallet connection', () => {
  it('waits for the server retry delay before reconnecting', async () => {
    const ctx = startupContext()
    mocks.create.mockRejectedValueOnce(Object.assign(new Error('Busy'), { status: 429, retryAfterMs: 9000 }))
    expect(await checkConnection(ctx)).toBeNull()
    await vi.advanceTimersByTimeAsync(8999)
    expect(ctx.dispatch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(ctx.dispatch).toHaveBeenCalledExactlyOnceWith('checkConnection')
  })

  it('distinguishes unchanged reads, same-total balance moves and actual events', async () => {
    const ctx = startupContext()
    const first = { boarding: { confirmed: 0 }, settled: 0, preconfirmed: 500, assets: [{ amount: 1n }] }
    wallet.getBalance.mockResolvedValue(first)
    await checkConnection(ctx)
    const before = activityRevision.value
    wallet.getBalance.mockResolvedValue(structuredClone(first))
    await refreshBalance(ctx)
    expect(activityRevision.value).toBe(before)
    wallet.getBalance.mockResolvedValue({ ...first, settled: 500, preconfirmed: 0 })
    await refreshBalance(ctx)
    expect(activityRevision.value).toBe(before + 1)
    const notify = wallet.notifyIncomingFunds.mock.calls[0][0]
    notify()
    notify()
    await vi.advanceTimersByTimeAsync(1200)
    expect(activityRevision.value).toBe(before + 2)
    await disconnect()
    notify()
    await vi.advanceTimersByTimeAsync(1200)
    expect(activityRevision.value).toBe(before + 2)
  })

  it('shares an ongoing scan and runs one trailing scan for newer activity', async () => {
    const ctx = startupContext()
    wallet.getBalance.mockResolvedValue({ boarding: { confirmed: 0 } })
    await checkConnection(ctx)
    const pending = Promise.withResolvers<unknown[]>()
    wallet.getActivityHistory.mockReturnValueOnce(pending.promise).mockResolvedValue([{ id: 'latest' }])
    const scans = [refreshHistory(ctx), refreshHistory(ctx), refreshHistory(ctx)]
    const notify = wallet.notifyIncomingFunds.mock.calls[0][0]
    for (let i = 0; i < 2; i++) {
      notify()
      await vi.advanceTimersByTimeAsync(1200)
      scans.push(refreshHistory(ctx))
    }
    expect(wallet.getActivityHistory).toHaveBeenCalledOnce()
    pending.resolve([])
    await Promise.all(scans)
    expect(wallet.getActivityHistory).toHaveBeenCalledTimes(2)
    expect(ctx.commit).not.toHaveBeenCalledWith('SET_ACTIVITY_HISTORY', [])
    expect(ctx.commit).toHaveBeenCalledWith('SET_ACTIVITY_HISTORY', [{ id: 'latest' }])
    await refreshHistory(ctx)
    expect(wallet.getActivityHistory).toHaveBeenCalledTimes(3)
  })

  it('drops an old scan across reconnect, even when the SDK returns the same wallet', async () => {
    const ctx = context() as unknown as WalletContext
    await checkConnection(ctx)
    const pending = Promise.withResolvers<unknown[]>()
    wallet.getActivityHistory.mockReturnValueOnce(pending.promise).mockResolvedValueOnce([])
    const old = refreshHistory(ctx)
    await disconnect()
    await checkConnection(ctx)
    await refreshHistory(ctx)
    pending.resolve([{ id: 'old' }])
    await old
    expect(wallet.getActivityHistory).toHaveBeenCalledTimes(2)
    expect(ctx.commit).not.toHaveBeenCalledWith('SET_ACTIVITY_HISTORY', [{ id: 'old' }])
  })

  it('leaves the SDK unloaded on guest startup', async () => {
    expect(sdkLoadsOnStartup).toBe(0)
    expect(tableLoadsOnStartup).toBe(0)
    const tableLoads = mocks.tableLoads
    const sdkLoads = mocks.sdkLoads
    const actions = context()
    const guest = { ...actions, rootState: { wallet: { privateKey: null, publicKey: null } } }
    expect(await checkConnection(guest as unknown as WalletContext)).toBeNull()
    expect(mocks.sdkLoads).toBe(sdkLoads)
    expect(mocks.tableLoads).toBe(tableLoads)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('re-reads current reservations on other-tab updates and detaches the observer on disconnect', async () => {
    await checkConnection(context() as unknown as WalletContext)
    expect(mocks.sync).toHaveBeenCalledWith(wallet)
    mocks.sync.mockClear()
    const changed = (key: string) => window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'stale' }))
    changed('other')
    expect(mocks.sync).not.toHaveBeenCalled()
    mocks.sync.mockImplementationOnce(() => { throw new Error('read failed') })
    changed('coinflip:beacon-order:v1:regtest:member')
    changed('coinflip:beacon-liquidity:v1:regtest:pool:member')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(mocks.sync).toHaveBeenCalledTimes(3)
    expect(mocks.sync).toHaveBeenLastCalledWith(wallet)
    await disconnect()
    changed('coinflip:beacon-order:v1:regtest:member')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(mocks.sync).toHaveBeenCalledTimes(3)
  })

  it('restores funded input holds before it publishes a connected wallet', async () => {
    const restoring = Promise.withResolvers<void>()
    mocks.restore.mockReturnValueOnce(restoring.promise)
    const actions = context()
    const ready = checkConnection(actions as unknown as WalletContext)
    await vi.waitFor(() => expect(mocks.restore).toHaveBeenCalledWith(wallet, {
      publicKey: '07'.repeat(32), network: 'regtest', operatorUrl: 'http://operator.test',
    }))
    expect(getSDKWallet()).toBeNull()
    expect(actions.commit).not.toHaveBeenCalledWith('SET_STATUS', 'connected')
    restoring.resolve()
    expect(await ready).toMatchObject({ network: 'regtest', dust: '330' })
    const connected = getSDKWallet()!
    expect(connected).toBe(wallet)
    expect(actions.commit).toHaveBeenCalledWith('SET_STATUS', 'connected')
    expect(walletTable(connected).readTable).toBe(mocks.read)
    await disconnect()
    expect(() => walletTable(connected)).toThrow('Wallet no longer connected')
  })

  it('recovers the initial balance after a failed and degraded read without starting a boarding settlement', async () => {
    const ctx = startupContext()
    wallet.getBalance.mockRejectedValueOnce(new Error('indexer unavailable'))
      .mockResolvedValueOnce({ boarding: { confirmed: 500 } })
      .mockResolvedValueOnce({ boarding: { confirmed: 500 } })
    wallet.getContractManager.mockResolvedValueOnce({ getSyncState: () => ({ mode: 'degraded', lastSyncedAt: 1 }) })
    await checkConnection(ctx)
    await vi.advanceTimersByTimeAsync(1999)
    expect(wallet.getBalance).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(wallet.getBalance).toHaveBeenCalledTimes(2)
    expect(ctx.state.balanceSynced).toBe(false)
    await vi.advanceTimersByTimeAsync(3999)
    expect(wallet.getBalance).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(ctx.state.balanceSynced).toBe(true)
    await vi.advanceTimersByTimeAsync(60000)
    expect(wallet.getBalance).toHaveBeenCalledTimes(3)
    expect(wallet.settle).not.toHaveBeenCalled()
  })

  it('bounds startup retries when the indexer stays unavailable', async () => {
    const ctx = startupContext()
    wallet.getBalance.mockRejectedValue(new Error('offline'))
    await checkConnection(ctx)
    await vi.advanceTimersByTimeAsync(60000)
    expect(wallet.getBalance).toHaveBeenCalledTimes(4)
    expect(ctx.state.balanceSynced).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('discards a late startup read when another refresh succeeded first', async () => {
    const ctx = startupContext()
    const late = Promise.withResolvers<unknown>()
    wallet.getBalance.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({ boarding: { confirmed: 0 } })
    await checkConnection(ctx)
    await vi.advanceTimersByTimeAsync(2000)
    await refreshBalance(ctx)
    late.resolve({ boarding: { confirmed: 500 } })
    await vi.advanceTimersByTimeAsync(60000)
    expect(ctx.commit).not.toHaveBeenCalledWith('SET_WALLET_BALANCE', { boarding: { confirmed: 500 } })
    expect(wallet.getBalance).toHaveBeenCalledTimes(3)
  })

  it.each(['disconnect', 'wallet change', 'timely refresh'])('stops startup reads after %s', async reason => {
    const ctx = startupContext()
    wallet.getBalance.mockRejectedValueOnce(new Error('offline'))
    await checkConnection(ctx)
    if (reason === 'disconnect') await disconnect()
    if (reason === 'wallet change') ctx.rootState.wallet.privateKey = 'other'
    if (reason === 'timely refresh') {
      wallet.getBalance.mockResolvedValueOnce({ boarding: { confirmed: 0 } })
      await refreshBalance(ctx)
      expect(ctx.state.balanceSynced).toBe(true)
    }
    await vi.advanceTimersByTimeAsync(60000)
    expect(wallet.getBalance).toHaveBeenCalledTimes(reason === 'timely refresh' ? 2 : 1)
  })

  it('only auto-settles confirmed boarding outputs', async () => {
    const actions = context()
    const ctx = actions as unknown as WalletContext
    await checkConnection(ctx)
    wallet.getBalance.mockResolvedValueOnce({ boarding: { total: 1000, confirmed: 0, unconfirmed: 1000 } })
    await refreshBalance(ctx)
    expect(wallet.settle).not.toHaveBeenCalled()
    wallet.getBalance.mockResolvedValueOnce({ boarding: { total: 1000, confirmed: 1000, unconfirmed: 0 } })
    await refreshBalance(ctx)
    await vi.waitFor(() => expect(wallet.settle).toHaveBeenCalledOnce())
  })
})

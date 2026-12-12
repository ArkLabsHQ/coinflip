import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkConnection, disconnect, getSDKWallet, refreshBalance } from './walletRuntime'

const mocks = vi.hoisted(() => ({ create: vi.fn(), restore: vi.fn() }))
vi.mock('@arkade-os/sdk', () => ({
  Wallet: { create: mocks.create },
  SingleKey: { fromHex: vi.fn() },
  RestArkProvider: class {},
  RestIndexerProvider: class {},
  EsploraProvider: class {},
}))
vi.mock('@/services/fundedPoolJournal', () => ({ restorePoolHolds: mocks.restore }))
vi.mock('@/services/walletNetwork', () => ({
  getWalletNetwork: async () => ({ network: 'regtest', operatorUrl: 'http://operator.test', esploraUrl: null }),
  rememberWalletNetwork: () => true,
}))
vi.mock('@/services/swaps', () => ({ initSwaps: vi.fn(async () => {}), destroySwaps: vi.fn(async () => {}) }))

const context = () => ({
  commit: vi.fn(),
  state: { server: 'http://operator.test', status: 'connected' },
  rootState: { wallet: { privateKey: 'key', publicKey: 'pubkey' } },
  dispatch: vi.fn(async () => {}),
})
type WalletContext = Parameters<typeof checkConnection>[0]
const wallet = {
  identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(7) },
  getArkadeInfo: vi.fn(async () => ({
    network: 'regtest', signerPubkey: 'operator', dust: 330n,
    unilateralExitDelay: 1024n, boardingExitDelay: 2048n, sessionDuration: 30n,
  })),
  getBalance: vi.fn(),
  getContractManager: vi.fn(async () => ({ getSyncState: () => ({ status: 'synced' }) })),
  clearSyncCursor: vi.fn(),
  getVtxoManager: vi.fn(async () => ({ migrateDeprecatedSignerVtxos: async () => {} })),
  getAddress: vi.fn(async () => 'ark'),
  getBoardingAddress: vi.fn(async () => 'onchain'),
  notifyIncomingFunds: vi.fn(async () => vi.fn()),
  settle: vi.fn(async () => 'settled'),
  dispose: vi.fn(async () => {}),
}

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); mocks.create.mockResolvedValue(wallet) })
afterEach(async () => { await disconnect() })

describe('Arcade wallet connection', () => {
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
    expect(getSDKWallet()).toBe(wallet)
    expect(actions.commit).toHaveBeenCalledWith('SET_STATUS', 'connected')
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

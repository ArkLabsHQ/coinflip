import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { arkade, type Wallet } from '@arkade-os/sdk'
import { checkSavedWager } from './beaconTable'
import { readWagerHistory, wagerHistoryKey } from './wagerHistory'

const api = vi.hoisted(() => ({
  recoverBeaconReceipt: vi.fn(),
  verifyFlipReceipt: vi.fn(),
  verifyPoolBootstrap: vi.fn(),
  createPoolGameVault: vi.fn(),
  submitPoolWalletStage: vi.fn(),
  executeBeaconStep: vi.fn(),
  refundExpiredBeaconOrder: vi.fn(),
}))
vi.mock('arkade-coinflip/beacon-vault', async original => ({ ...await original<object>(), ...api }))
vi.mock('arkade-coinflip/dist/pool-game-vault.js', async original => ({ ...await original<object>(), ...api }))

const key = 'coinflip:beacon-order:v1:regtest:' + 'aa'.repeat(32)
const orderTxid = '11'.repeat(32)
const descriptor = { network: 'regtest', beacon: { games: 2 }, controlAssetId: 'original' }
const stage = { confirmed: true, arkTxid: orderTxid, inputOutpoints: [{ txid: '22'.repeat(32), vout: 0 }] }
const raw = JSON.stringify({ descriptor, stage })
const wallet = {
  network: { name: 'regtest' },
  identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(170) },
} as unknown as Wallet
const publish = vi.fn()
const client = { dispose: vi.fn() }

describe('saved wager background checks', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    localStorage.setItem(key, raw)
    vi.spyOn(arkade.Arkade, 'connect').mockResolvedValue(client as unknown as arkade.Arkade)
    api.verifyFlipReceipt.mockReturnValue(true)
    api.recoverBeaconReceipt.mockResolvedValue({ orderTxid })
    publish.mockReturnValue(true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    expect(api.submitPoolWalletStage).not.toHaveBeenCalled()
    expect(api.executeBeaconStep).not.toHaveBeenCalled()
    expect(api.refundExpiredBeaconOrder).not.toHaveBeenCalled()
  })

  it('leaves unconfirmed signed stages entirely to manual recovery', async () => {
    const signed = JSON.stringify({ descriptor, stage: { ...stage, confirmed: false } })
    localStorage.setItem(key, signed)
    expect(await checkSavedWager(wallet, publish)).toBe('none')
    expect(arkade.Arkade.connect).not.toHaveBeenCalled()
    expect(localStorage.getItem(key)).toBe(signed)
  })

  it('preserves the journal on index lag, invalid proof, wrong order or bootstrap failure', async () => {
    api.recoverBeaconReceipt.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ orderTxid: '33'.repeat(32) })
    expect(await checkSavedWager(wallet, publish)).toBe('pending')
    await expect(checkSavedWager(wallet, publish)).rejects.toThrow(/verified/)
    api.verifyFlipReceipt.mockReturnValueOnce(false)
    await expect(checkSavedWager(wallet, publish)).rejects.toThrow(/verified/)
    api.verifyPoolBootstrap.mockRejectedValueOnce(new Error('Invalid bootstrap'))
    await expect(checkSavedWager(wallet, publish)).rejects.toThrow('Invalid bootstrap')
    expect(client.dispose).toHaveBeenCalledTimes(4)
    expect(localStorage.getItem(key)).toBe(raw)
    expect(publish).not.toHaveBeenCalled()
  })

  it('cannot clear a replacement journal even when its transaction ID matches', async () => {
    const updated = JSON.stringify({ descriptor, stage: { ...stage, revision: 2 } })
    api.verifyPoolBootstrap.mockImplementation(() => localStorage.setItem(key, updated))
    expect(await checkSavedWager(wallet, publish)).toBe('none')
    expect(publish).not.toHaveBeenCalled()
    expect(localStorage.getItem(key)).toBe(updated)
    expect(readWagerHistory(key)).toEqual([])
  })

  it('only consumes an indexed result accepted by the still-current wallet view', async () => {
    publish.mockReturnValueOnce(false)
    expect(await checkSavedWager(wallet, publish)).toBe('pending')
    expect(localStorage.getItem(key)).toBe(raw)
    expect(readWagerHistory(key)).toEqual([])
    expect(await checkSavedWager(wallet, publish)).toBe('done')
    expect(readWagerHistory(key)).toEqual([orderTxid])
    expect(publish).toHaveBeenLastCalledWith({ orderTxid, receipt: { orderTxid } })
    expect(localStorage.getItem(key)).toBeNull()
    expect(localStorage.getItem(key + ':vault:original')).toBe(JSON.stringify(descriptor))
    expect(await checkSavedWager(wallet, publish)).toBe('none')
  })

  it('preserves unreadable history while still delivering an indexed result', async () => {
    localStorage.setItem(wagerHistoryKey(key), 'unreadable')
    expect(await checkSavedWager(wallet, publish)).toBe('done')
    expect(publish).toHaveBeenCalledExactlyOnceWith({ orderTxid, receipt: { orderTxid } })
    expect(localStorage.getItem(wagerHistoryKey(key))).toBe('unreadable')
    expect(localStorage.getItem(key)).toBeNull()
  })

  it('distinguishes an indexed refund from an unknown result', async () => {
    api.recoverBeaconReceipt.mockResolvedValueOnce('refunded')
    expect(await checkSavedWager(wallet, publish)).toBe('done')
    expect(publish).toHaveBeenCalledExactlyOnceWith({ orderTxid, receipt: undefined })
    expect(api.verifyPoolBootstrap).toHaveBeenCalledOnce()
    expect(api.verifyFlipReceipt).not.toHaveBeenCalled()
    expect(readWagerHistory(key)).toEqual([orderTxid])
    expect(localStorage.getItem(key)).toBeNull()
  })
})

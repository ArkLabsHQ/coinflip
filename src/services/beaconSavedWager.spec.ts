import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { arkade, type Wallet } from '@arkade-os/sdk'
import { timeOfRound } from '@arkade-os/spellbook/quicknet'
import { checkSavedWager, resumeTable } from './beaconTable'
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
const admission = { orderTxid, round: 34757129, stakeSats: 500, code: 0, slot: 0 }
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

  it('shows a matched admission only for the current journal after bootstrap verification', async () => {
    const show = vi.fn()
    api.recoverBeaconReceipt.mockImplementation(async (_client, _descriptor, _order, report) => {
      report({ phase: 'admitted', round: admission.round, admission })
    })
    api.verifyPoolBootstrap.mockRejectedValueOnce(new Error('Invalid bootstrap'))
    await expect(checkSavedWager(wallet, publish, show)).rejects.toThrow('Invalid bootstrap')
    expect(show).not.toHaveBeenCalled()
    expect(await checkSavedWager(wallet, publish, show)).toBe('pending')
    expect(show).toHaveBeenCalledExactlyOnceWith(admission)
    expect(localStorage.getItem(key)).toBe(raw)
    expect(readWagerHistory(key)).toEqual([])
    api.verifyPoolBootstrap.mockImplementation(() => localStorage.removeItem(key))
    expect(await checkSavedWager(wallet, publish, show)).toBe('none')
    expect(show).toHaveBeenCalledOnce()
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

describe('resuming a confirmed wager', () => {
  it.each(['blocked', 'settled', 'renewed', 'relay'] as const)('rechecks the exact head after an assist (%s)', async mode => {
    vi.resetAllMocks()
    const { round } = admission, headTxid = '44'.repeat(32)
    vi.useFakeTimers({ now: timeOfRound(round) * 1000 })
    localStorage.setItem(key, raw)
    vi.spyOn(arkade.Arkade, 'connect').mockResolvedValue(client as unknown as arkade.Arkade)
    const receipt = { orderTxid }
    api.verifyFlipReceipt.mockReturnValue(true)
    let attempted = false, checks = 0
    api.executeBeaconStep.mockImplementation(async (_client, _descriptor, options) => {
      attempted = true
      options.onSettlement({ round, txid: headTxid, vout: 0, issue: mode === 'relay' ? 'proof-unavailable' : 'unsupported-proof' })
      throw new Error('Rejected')
    })
    api.recoverBeaconReceipt.mockImplementation(async (_client, _descriptor, _order, report) => {
      if (attempted) {
        checks++
        if (mode === 'settled' || checks > 1) return receipt
      }
      report({ phase: 'admitted', round, headTxid: attempted && mode === 'renewed' ? '55'.repeat(32) : headTxid, admission })
    })
    const outcome = vi.fn()
    const run = resumeTable(wallet, vi.fn()).then(outcome, outcome)
    try {
      await vi.advanceTimersByTimeAsync(5600)
      expect(checks).toBe(1)
      if (mode === 'blocked') {
        expect(outcome).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringMatching(/operator could not verify/) }))
        expect(localStorage.getItem(key)).toBe(raw)
        expect(readWagerHistory(key)).toEqual([])
      } else {
        if (mode !== 'settled') expect(outcome).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1500)
        expect(outcome).toHaveBeenCalledExactlyOnceWith(receipt)
        expect(readWagerHistory(key)).toEqual([orderTxid])
      }
      expect(api.submitPoolWalletStage).not.toHaveBeenCalled()
      expect(api.refundExpiredBeaconOrder).not.toHaveBeenCalled()
    } finally {
      await vi.runAllTimersAsync()
      await run
      vi.useRealTimers()
      vi.restoreAllMocks()
      localStorage.clear()
    }
  })

  it('can finish verifying while its settlement assist is still in flight', async () => {
    vi.resetAllMocks()
    const round = 34757129
    vi.useFakeTimers({ now: timeOfRound(round) * 1000 + 2000 })
    localStorage.setItem(key, raw)
    const helper = { dispose: vi.fn() }
    vi.spyOn(arkade.Arkade, 'connect')
      .mockResolvedValueOnce(client as unknown as arkade.Arkade)
      .mockResolvedValueOnce(helper as unknown as arkade.Arkade)
    const assist = Promise.withResolvers<void>()
    const receipt = { orderTxid }
    api.verifyFlipReceipt.mockReturnValue(true)
    api.executeBeaconStep.mockReturnValue(assist.promise)
    api.recoverBeaconReceipt.mockImplementation(async (_client, _descriptor, _order, report) => {
      report({ phase: 'admitted', round })
      if (api.executeBeaconStep.mock.calls.length) return receipt
    })
    const outcome = vi.fn()
    const resume = resumeTable(wallet, vi.fn()).then(outcome, outcome)
    try {
      await vi.advanceTimersByTimeAsync(4500)
      expect(api.executeBeaconStep).toHaveBeenCalledExactlyOnceWith(helper, descriptor, {
        expectedRound: round, signal: expect.any(AbortSignal), onSettlement: expect.any(Function),
      })
      const { signal } = api.executeBeaconStep.mock.calls[0][2]
      expect(signal.aborted).toBe(false)
      expect(localStorage.getItem(key)).toBe(raw)
      expect(outcome).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1000)
      expect(outcome).toHaveBeenCalledExactlyOnceWith(receipt)
      expect(api.verifyFlipReceipt).toHaveBeenCalledExactlyOnceWith(receipt)
      expect(api.submitPoolWalletStage).not.toHaveBeenCalled()
      expect(api.refundExpiredBeaconOrder).not.toHaveBeenCalled()
      expect(localStorage.getItem(key)).toBeNull()
      expect(readWagerHistory(key)).toEqual([orderTxid])
      expect(signal.aborted).toBe(true)
      expect(client.dispose).toHaveBeenCalledOnce()

      assist.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(helper.dispose).toHaveBeenCalledOnce()
    } finally {
      assist.resolve()
      try {
        await vi.runAllTimersAsync()
        await resume
      } finally {
        vi.useRealTimers()
        vi.restoreAllMocks()
        localStorage.clear()
      }
    }
  })
})

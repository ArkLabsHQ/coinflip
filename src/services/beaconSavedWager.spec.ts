import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { arkade, type Wallet } from '@arkade-os/sdk'
import { timeOfRound } from '@arkade-os/spellbook/evmnet-clock'
import { checkSavedWager, resumeTable } from './beaconTable'
import { readWagerHistory, wagerHistoryKey } from './wagerHistory'

const api = vi.hoisted(() => ({
  recoverBeaconReceipt: vi.fn(),
  verifyFlipReceipt: vi.fn(),
  verifyPoolBootstrap: vi.fn(),
  createPoolGameVault: vi.fn(),
  executeBeaconStep: vi.fn(),
}))
vi.mock('arkade-coinflip/beacon-vault', async original => ({
  ...await original<object>(), ...api,
  createBeaconReceiptReader: (client: unknown) => (...args: unknown[]) => api.recoverBeaconReceipt(client, ...args),
}))
vi.mock('arkade-coinflip/dist/pool-game-vault.js', async original => ({ ...await original<object>(), ...api }))

const key = 'coinflip:beacon-order:v1:regtest:' + 'aa'.repeat(32) + ':lane:elastic'
const orderTxid = '11'.repeat(32)
const admission = { orderTxid, drand: 'evmnet', round: 23225211, stakeSats: 500, code: 0, slot: 0 } as const
const receipt = { ...admission, txid: '66'.repeat(32), payoutSats: 990 }
const descriptor = {
  network: 'regtest', controlAssetId: '44'.repeat(32) + '0200', shareAssetId: '44'.repeat(32) + '0100',
  beacon: { games: 2, admissionProof: 1, atomicLiquidity: 1, directAdmission: 1, pairedDirect: 1,
    fastSettlement: 1, elasticDirect: 1, drand: 'evmnet', depositFeeBps: 50, withdrawalFeeBps: 75 },
}
const stage = {
  submitted: true, confirmed: true, arkTxid: orderTxid, inputOutpoints: [{ txid: '22'.repeat(32), vout: 0 }],
  direct: { round: admission.round, headTxid: '33'.repeat(32), ownerPubkey: 'aa'.repeat(32), controlAssetId: descriptor.controlAssetId,
    ticketHex: '4d3f020effb61cf7f8eedbdddb9c04df5bece03e19974c30d6624e771b3435f9f401000000c70b1f6b007805d34ddd326157958eec3fc817b601' },
}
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
    api.recoverBeaconReceipt.mockResolvedValue(receipt)
    publish.mockReturnValue(true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    expect(api.executeBeaconStep).not.toHaveBeenCalled()
  })

  it('leaves unconfirmed signed stages entirely to manual recovery', async () => {
    const signed = JSON.stringify({ descriptor, stage: { ...stage, confirmed: false } })
    localStorage.setItem(key, signed)
    expect(await checkSavedWager(wallet, publish)).toBe('none')
    expect(arkade.Arkade.connect).not.toHaveBeenCalled()
    expect(localStorage.getItem(key)).toBe(signed)
  })

  it('preserves the journal on index lag, invalid proof, wrong order or bootstrap failure', async () => {
    api.recoverBeaconReceipt.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ ...receipt, orderTxid: '33'.repeat(32) })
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
      report({ phase: 'admitted', drand: 'evmnet', round: admission.round, admission })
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
    expect(publish).toHaveBeenLastCalledWith({ orderTxid, receipt })
    expect(localStorage.getItem(key)).toBeNull()
    expect(await checkSavedWager(wallet, publish)).toBe('none')
  })

  it('preserves unreadable history while still delivering an indexed result', async () => {
    localStorage.setItem(wagerHistoryKey(key), 'unreadable')
    expect(await checkSavedWager(wallet, publish)).toBe('done')
    expect(publish).toHaveBeenCalledExactlyOnceWith({ orderTxid, receipt })
    expect(localStorage.getItem(wagerHistoryKey(key))).toBe('unreadable')
    expect(localStorage.getItem(key)).toBeNull()
  })

  it.each(['refunded', { ...receipt, drand: undefined }])('keeps the journal when a lookup returns no valid evmnet draw (%#)', async result => {
    api.recoverBeaconReceipt.mockResolvedValueOnce(result)
    await expect(checkSavedWager(wallet, publish)).rejects.toThrow(/verified/)
    expect(publish).not.toHaveBeenCalled()
    expect(api.verifyFlipReceipt).not.toHaveBeenCalled()
    expect(readWagerHistory(key)).toEqual([])
    expect(localStorage.getItem(key)).toBe(raw)
  })

  it.each(['background', 'manual'])('releases %s recovery and disposes a late connection', async mode => {
    vi.useFakeTimers()
    const held = Promise.withResolvers<arkade.Arkade>()
    vi.mocked(arkade.Arkade.connect).mockReturnValueOnce(held.promise)
    try {
      const check = mode === 'manual'
        ? expect(resumeTable(wallet, vi.fn(), orderTxid)).rejects.toThrow('Your wager is saved')
        : expect(checkSavedWager(wallet, publish)).resolves.toBe('pending')
      await vi.advanceTimersByTimeAsync(8_000)
      await check
      held.resolve(client as unknown as arkade.Arkade)
      await vi.advanceTimersByTimeAsync(0)
      expect(client.dispose).toHaveBeenCalledOnce()
      expect(localStorage.getItem(key)).toBe(raw)
      expect(publish).not.toHaveBeenCalled()
      expect(api.recoverBeaconReceipt).not.toHaveBeenCalled()
      expect(await checkSavedWager(wallet, publish)).toBe('done')
    } finally { vi.useRealTimers() }
  })

  it('keeps the background observer retryable after a receipt read stalls', async () => {
    vi.useFakeTimers()
    const held = Promise.withResolvers<typeof receipt>()
    api.recoverBeaconReceipt.mockReturnValueOnce(held.promise)
    const show = vi.fn()
    const check = checkSavedWager(wallet, publish, show)
    try {
      await vi.advanceTimersByTimeAsync(8_000)
      expect(await check).toBe('pending')
      expect(localStorage.getItem(key)).toBe(raw)
      expect(client.dispose).toHaveBeenCalledOnce()

      api.recoverBeaconReceipt.mock.calls[0][3]({ phase: 'admitted', drand: 'evmnet', round: admission.round, admission })
      held.resolve(receipt)
      await vi.advanceTimersByTimeAsync(0)
      expect(show).not.toHaveBeenCalled()
      expect(publish).not.toHaveBeenCalled()
      expect(localStorage.getItem(key)).toBe(raw)

      expect(await checkSavedWager(wallet, publish, show)).toBe('done')
      expect(publish).toHaveBeenCalledExactlyOnceWith({ orderTxid, receipt })
    } finally { held.resolve(receipt); vi.useRealTimers() }
  })
})

describe('saved wager receipt deadlines', () => {
  it.each(['first read', 'after admission'] as const)('ends a stalled %s and permits another lookup', async phase => {
    vi.resetAllMocks()
    vi.useFakeTimers({ now: timeOfRound(admission.round) * 1000 + 1_500 })
    localStorage.setItem(key, raw)
    vi.spyOn(arkade.Arkade, 'connect').mockResolvedValue(client as unknown as arkade.Arkade)
    api.verifyFlipReceipt.mockReturnValue(true)

    const held = Promise.withResolvers<typeof receipt>()
    const recovered = Promise.withResolvers<typeof receipt>()
    if (phase === 'after admission') {
      api.recoverBeaconReceipt.mockImplementationOnce(async (_client, _descriptor, _order, report) => {
        report({ phase: 'admitted', drand: 'evmnet', round: admission.round, admission })
      })
    }
    api.recoverBeaconReceipt.mockReturnValueOnce(held.promise).mockReturnValueOnce(recovered.promise)

    const expired = vi.fn(), progress = vi.fn(), retryProgress = vi.fn()
    const action = resumeTable(wallet, progress, orderTxid).then(expired, expired)
    try {
      const readStart = phase === 'after admission' ? 450 : 0
      await vi.advanceTimersByTimeAsync(readStart + 7_999)
      expect(expired).not.toHaveBeenCalled()
      const funded = { orderTxid, controlAssetId: descriptor.controlAssetId }
      expect(progress).toHaveBeenNthCalledWith(1, 'Verifying draw…', undefined, funded)
      if (phase === 'after admission') expect(progress).toHaveBeenLastCalledWith('Waiting for settlement…')
      const report = api.recoverBeaconReceipt.mock.calls.at(-1)?.[3]
      expect(report).toBeTypeOf('function')

      await vi.advanceTimersByTimeAsync(1)
      await action
      expect(expired).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringMatching(/Your wager is saved/) }))
      expect(client.dispose).toHaveBeenCalledOnce()
      expect(localStorage.getItem(key)).toBe(raw)

      const retryOutcome = vi.fn()
      const retry = resumeTable(wallet, retryProgress, orderTxid).then(retryOutcome, retryOutcome)
      await vi.advanceTimersByTimeAsync(0)
      const progressUpdates = progress.mock.calls.length
      report({ phase: 'verifying', drand: 'evmnet', round: admission.round })
      held.resolve(receipt)
      await vi.advanceTimersByTimeAsync(0)
      expect(progress).toHaveBeenCalledTimes(progressUpdates)
      expect(retryProgress.mock.calls).toEqual([['Verifying draw…', undefined, funded]])
      expect(retryOutcome).not.toHaveBeenCalled()
      expect(localStorage.getItem(key)).toBe(raw)
      expect(readWagerHistory(key)).toEqual([])

      recovered.resolve(receipt)
      await retry
      expect(retryOutcome).toHaveBeenCalledExactlyOnceWith(receipt)
      expect(api.verifyFlipReceipt).toHaveBeenCalledExactlyOnceWith(receipt)
      expect(localStorage.getItem(key)).toBeNull()
      expect(readWagerHistory(key)).toEqual([orderTxid])
    } finally {
      held.resolve(receipt)
      recovered.resolve(receipt)
      await vi.runAllTimersAsync()
      vi.useRealTimers()
      vi.restoreAllMocks()
      localStorage.clear()
    }
  })
})

describe('resuming a confirmed wager', () => {
  it.each(['blocked', 'settled', 'renewed', 'relay'] as const)('rechecks the exact head after an assist (%s)', async mode => {
    vi.resetAllMocks()
    const { round } = admission, headTxid = '44'.repeat(32)
    vi.useFakeTimers({ now: timeOfRound(round) * 1000 + 2_000 })
    localStorage.setItem(key, raw)
    vi.spyOn(arkade.Arkade, 'connect').mockResolvedValue(client as unknown as arkade.Arkade)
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
      report({ phase: 'admitted', drand: 'evmnet', round, headTxid: attempted && mode === 'renewed' ? '55'.repeat(32) : headTxid, admission })
    })
    const outcome = vi.fn()
    const run = resumeTable(wallet, vi.fn(), orderTxid).then(outcome, outcome)
    try {
      await vi.advanceTimersByTimeAsync(8_000)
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
    const { round } = admission
    vi.useFakeTimers({ now: timeOfRound(round) * 1000 + 2000 })
    localStorage.setItem(key, raw)
    const helper = { dispose: vi.fn() }
    vi.spyOn(arkade.Arkade, 'connect')
      .mockResolvedValueOnce(client as unknown as arkade.Arkade)
      .mockResolvedValueOnce(helper as unknown as arkade.Arkade)
    const assist = Promise.withResolvers<void>()
    api.verifyFlipReceipt.mockReturnValue(true)
    api.executeBeaconStep.mockReturnValue(assist.promise)
    api.recoverBeaconReceipt.mockImplementation(async (_client, _descriptor, _order, report) => {
      report({ phase: 'admitted', drand: 'evmnet', round })
      if (api.executeBeaconStep.mock.calls.length) return receipt
    })
    const outcome = vi.fn()
    const resume = resumeTable(wallet, vi.fn(), orderTxid).then(outcome, outcome)
    try {
      await vi.advanceTimersByTimeAsync(7_000)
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

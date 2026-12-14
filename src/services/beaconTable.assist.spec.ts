import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { ProviderUnavailableError, type Wallet } from '@arkade-os/sdk'
import { futureRound } from '@arkade-os/spellbook/quicknet'
import type { FlipReceipt } from 'arkade-coinflip/beacon-vault'
import { resumeTable } from './beaconTable'

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  recover: vi.fn(),
  refund: vi.fn(),
  step: vi.fn(),
  verifyBootstrap: vi.fn(),
  verifyReceipt: vi.fn(),
}))
vi.mock('@arkade-os/sdk', async importOriginal => {
  const sdk = await importOriginal<typeof import('@arkade-os/sdk')>()
  return { ...sdk, arkade: { ...sdk.arkade, Arkade: { connect: mocks.connect } } }
})
vi.mock('arkade-coinflip/beacon-vault', async importOriginal => ({
  ...await importOriginal<typeof import('arkade-coinflip/beacon-vault')>(),
  createBeaconReceiptReader: (client: unknown) => (...args: unknown[]) => mocks.recover(client, ...args),
  refundExpiredBeaconOrder: mocks.refund,
  executeBeaconStep: mocks.step, verifyFlipReceipt: mocks.verifyReceipt,
}))
vi.mock('arkade-coinflip/dist/pool-game-vault.js', async importOriginal => ({
  ...await importOriginal<typeof import('arkade-coinflip/dist/pool-game-vault.js')>(),
  createPoolGameVault: vi.fn(), verifyPoolBootstrap: mocks.verifyBootstrap,
}))

const wallet = {
  network: { name: 'regtest' },
  identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(170) },
} as unknown as Wallet
const descriptor = {
  network: 'regtest', controlAssetId: '44'.repeat(34),
  beacon: { games: 2, admissionProof: 1 },
}
const orderTxid = '22'.repeat(32)
const key = 'coinflip:beacon-order:v1:regtest:' + 'aa'.repeat(32)
const state = { descriptor, status: 'ready' }
const receipt = { orderTxid, txid: '55'.repeat(32) } as FlipReceipt
const observer = { dispose: vi.fn() }
const refundRunner = { dispose: vi.fn() }
const vaultRunner = { dispose: vi.fn() }

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  mocks.connect.mockResolvedValueOnce(observer).mockResolvedValueOnce(refundRunner).mockResolvedValue(vaultRunner)
  mocks.refund.mockResolvedValue({ action: 'waiting' })
  mocks.verifyReceipt.mockReturnValue(true)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(state)))
  localStorage.setItem(key, JSON.stringify({
    descriptor, stage: { arkTxid: orderTxid, confirmed: true, inputOutpoints: [{ txid: '11'.repeat(32), vout: 0 }] },
  }))
})

afterEach(() => {
  localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Browser wager recovery during stalled assistance', () => {
  it('keeps the original observer and never spends on a failed index lookup', async () => {
    const raw = localStorage.getItem(key)
    const sdk = createRequire(import.meta.url)('@arkade-os/sdk') as typeof import('@arkade-os/sdk')
    mocks.recover.mockRejectedValueOnce(new sdk.ProviderUnavailableError('indexer request failed'))
      .mockRejectedValueOnce(new Error('indexer request failed'))
      .mockRejectedValueOnce(new ProviderUnavailableError('indexer unavailable: 429 Too Many Requests'))
      .mockResolvedValueOnce(receipt)
    const action = resumeTable(wallet, vi.fn(), orderTxid)
    await vi.advanceTimersByTimeAsync(999)
    expect(mocks.recover).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(mocks.recover).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mocks.recover).toHaveBeenCalledTimes(3)
    expect(localStorage.getItem(key)).toBe(raw)
    await vi.advanceTimersByTimeAsync(1)
    await expect(action).resolves.toEqual(receipt)
    expect(mocks.connect).toHaveBeenCalledOnce()
    expect(mocks.step).not.toHaveBeenCalled()
    expect(mocks.refund).not.toHaveBeenCalled()
    expect(mocks.verifyReceipt).toHaveBeenCalledExactlyOnceWith(receipt)
    expect(localStorage.getItem(key)).toBeNull()
  })

  it('does not retry a rejected receipt as a transient indexer error', async () => {
    mocks.recover.mockRejectedValueOnce(new Error('Invalid settlement proof'))
    await expect(resumeTable(wallet, vi.fn(), orderTxid)).rejects.toThrow('Invalid settlement proof')
    expect(mocks.recover).toHaveBeenCalledOnce()
    expect(localStorage.getItem(key)).toBeTruthy()
  })

  it('keeps polling for an indexed refund while the exact refund RPC is held', async () => {
    const request = Promise.withResolvers<{ action: 'waiting' }>()
    mocks.refund.mockReturnValue(request.promise)
    const action = resumeTable(wallet, vi.fn(), orderTxid)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mocks.refund).toHaveBeenCalledOnce()
    const signal = mocks.refund.mock.calls[0][3] as AbortSignal
    expect(signal.aborted).toBe(false)
    expect(mocks.refund).toHaveBeenCalledWith(refundRunner, descriptor, orderTxid, signal)
    expect(localStorage.getItem(key)).toBeTruthy()
    expect(refundRunner.dispose).not.toHaveBeenCalled()

    mocks.recover.mockResolvedValue('refunded')
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(action).resolves.toBeUndefined()
    expect(localStorage.getItem(key)).toBeNull()
    expect(observer.dispose).toHaveBeenCalledOnce()
    expect(refundRunner.dispose).not.toHaveBeenCalled()
    expect(signal.aborted).toBe(true)

    request.resolve({ action: 'waiting' })
    await vi.advanceTimersByTimeAsync(0)
    expect(refundRunner.dispose).toHaveBeenCalledOnce()
    expect(mocks.step).not.toHaveBeenCalled()
  })

  it('lets an accepted evmnet spend finish indexing before racing the keeper or declaring a delay', async () => {
    const evmnet = { ...descriptor, beacon: { ...descriptor.beacon, drand: 'evmnet' } }
    const raw = JSON.stringify({ descriptor: evmnet, stage: {
      arkTxid: orderTxid, confirmed: true, inputOutpoints: [{ txid: '11'.repeat(32), vout: 0 }],
    } })
    localStorage.setItem(key, raw)
    const round = 23_239_831
    vi.setSystemTime(new Date('2026-12-14T09:32:00Z'))
    let phase = 'accepted'
    mocks.recover.mockImplementation(async (_client, _descriptor, _order, report) => {
      report({ phase, round, drand: 'evmnet' })
    })
    const action = resumeTable(wallet, vi.fn(), orderTxid)
    // The operator's timestamp already exceeds the old draw-based cutoff.
    await vi.advanceTimersByTimeAsync(7_500)
    expect(mocks.step).not.toHaveBeenCalled()
    phase = 'admitted'
    await vi.advanceTimersByTimeAsync(6_000)
    expect(mocks.step).not.toHaveBeenCalled()
    expect(localStorage.getItem(key)).toBe(raw)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(mocks.step).toHaveBeenCalledOnce()
    phase = 'verifying'
    await vi.advanceTimersByTimeAsync(4_000)
    expect(localStorage.getItem(key)).toBe(raw)
    const result = { ...receipt, drand: 'evmnet' }
    mocks.recover.mockResolvedValue(result)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(action).resolves.toEqual(result)
    expect(localStorage.getItem(key)).toBeNull()
  })

  it('shows a verified indexed payout while the vault submit is held', async () => {
    const request = Promise.withResolvers<{ action: 'admitted' }>()
    mocks.step.mockReturnValue(request.promise)
    const action = resumeTable(wallet, vi.fn(), orderTxid)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mocks.step).toHaveBeenCalledExactlyOnceWith(vaultRunner, descriptor, expect.objectContaining({
      recoveryOnly: false, refundOrders: false, signal: expect.any(AbortSignal),
    }))
    const signal = mocks.step.mock.calls[0][2].signal as AbortSignal
    expect(signal.aborted).toBe(false)
    expect(localStorage.getItem(key)).toBeTruthy()

    mocks.recover.mockResolvedValue(receipt)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(action).resolves.toEqual(receipt)
    expect(mocks.verifyReceipt).toHaveBeenCalledExactlyOnceWith(receipt)
    expect(localStorage.getItem(key)).toBeNull()
    expect(signal.aborted).toBe(true)
    expect(vaultRunner.dispose).not.toHaveBeenCalled()

    request.resolve({ action: 'admitted' })
    await vi.advanceTimersByTimeAsync(0)
    expect(vaultRunner.dispose).toHaveBeenCalledOnce()
    expect(mocks.step).toHaveBeenCalledOnce()
  })

  it('prevents a held refund from starting a vault scan after indexed admission', async () => {
    const request = Promise.withResolvers<{ action: 'waiting' }>()
    mocks.refund.mockReturnValue(request.promise)
    const progress = vi.fn()
    const action = resumeTable(wallet, progress, orderTxid)
    await vi.advanceTimersByTimeAsync(5_000)
    const signal = mocks.refund.mock.calls[0][3] as AbortSignal
    const round = futureRound(Math.floor(Date.now() / 1000), 10)
    mocks.recover.mockImplementation(async (_client, _descriptor, _order, report) => {
      report({ phase: 'admitted', round })
    })

    await vi.advanceTimersByTimeAsync(1_000)
    expect(progress).toHaveBeenLastCalledWith(expect.stringMatching(/^Awaiting draw /))
    expect(signal.aborted).toBe(true)
    expect(localStorage.getItem(key)).toBeTruthy()
    expect(refundRunner.dispose).not.toHaveBeenCalled()

    request.resolve({ action: 'waiting' })
    await vi.advanceTimersByTimeAsync(0)
    expect(refundRunner.dispose).toHaveBeenCalledOnce()
    expect(mocks.step).not.toHaveBeenCalled()
    mocks.recover.mockResolvedValue(receipt)
    await vi.advanceTimersByTimeAsync(3_500)
    await expect(action).resolves.toEqual(receipt)
  })

  it.each(['keeper-delayed', 'unsupported-proof', 'recovery-only'] as const)(
    'honors the %s funding hold during browser assistance', async admissionPause => {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...state, admissionPause })))
      const action = resumeTable(wallet, vi.fn(), orderTxid)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(mocks.step).toHaveBeenCalledExactlyOnceWith(vaultRunner, descriptor, expect.objectContaining({
        recoveryOnly: true, refundOrders: false,
      }))
      mocks.recover.mockResolvedValue('refunded')
      await vi.advanceTimersByTimeAsync(1_000)
      await action
    },
  )
})

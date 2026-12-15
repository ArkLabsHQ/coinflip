import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { ProviderUnavailableError, type Wallet } from '@arkade-os/sdk'
import { timeOfRound } from '@arkade-os/spellbook/evmnet-clock'
import { verifyFlipReceipt } from 'arkade-coinflip/beacon-receipt'
import type { FlipReceipt } from 'arkade-coinflip/beacon-vault'
import { resumeTable } from './beaconTable'

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  recover: vi.fn(),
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
  network: 'regtest', controlAssetId: '44'.repeat(32) + '0200', shareAssetId: '44'.repeat(32) + '0100',
  beacon: { games: 2, admissionProof: 1, atomicLiquidity: 1, directAdmission: 1, pairedDirect: 1,
    fastSettlement: 1, elasticDirect: 1, drand: 'evmnet', depositFeeBps: 50, withdrawalFeeBps: 75 },
}
const orderTxid = '22'.repeat(32)
const key = 'coinflip:beacon-order:v1:regtest:' + 'aa'.repeat(32) + ':lane:elastic'
const receipt: FlipReceipt = {
  drand: 'evmnet', orderTxid, txid: '55'.repeat(32), round: 23225211, side: 'heads', result: 'heads',
  code: 0, roll: 0, stakeSats: 500, payoutSats: 990, slot: 0, edgeBps: 100,
  ticketHex: '4d3f020effb61cf7f8eedbdddb9c04df5bece03e19974c30d6624e771b3435f9f401000000c70b1f6b007805d34ddd326157958eec3fc817b601',
  signature: '02b338055e58aa37fb4e36798dde01c2d662e711f9461b64c6d83384b377ad1d1ef32a8d559294e0983b0d9a0a7f912aa3d5c970d41310c7010f14a1ba4639e4',
  randomness: 'cf14b4886cbf7581fce6768f97470145e8cbcd6febfd11f3d71488e0b65d2d28',
}
const observer = { dispose: vi.fn() }
const vaultRunner = { dispose: vi.fn() }

beforeEach(() => {
  vi.useFakeTimers({ now: timeOfRound(receipt.round) * 1000 + 2_000 })
  vi.resetAllMocks()
  mocks.connect.mockResolvedValueOnce(observer).mockResolvedValue(vaultRunner)
  mocks.verifyReceipt.mockImplementation(verifyFlipReceipt)
  localStorage.setItem(key, JSON.stringify({
    descriptor, stage: {
      arkTxid: orderTxid, submitted: true, confirmed: true, inputOutpoints: [{ txid: '11'.repeat(32), vout: 0 }],
      direct: { round: receipt.round, ticketHex: receipt.ticketHex, headTxid: '33'.repeat(32),
        ownerPubkey: 'aa'.repeat(32), controlAssetId: descriptor.controlAssetId },
    },
  }))
})

afterEach(() => {
  localStorage.clear()
  vi.useRealTimers()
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
    expect(mocks.verifyReceipt).toHaveBeenCalledExactlyOnceWith(receipt)
    expect(localStorage.getItem(key)).toBeNull()
  })

  it('does not retry a rejected receipt as a transient indexer error', async () => {
    mocks.recover.mockRejectedValueOnce(new Error('Invalid settlement proof'))
    await expect(resumeTable(wallet, vi.fn(), orderTxid)).rejects.toThrow('Invalid settlement proof')
    expect(mocks.recover).toHaveBeenCalledOnce()
    expect(localStorage.getItem(key)).toBeTruthy()
  })

  it('waits for the accepted spend to be indexed before assisting the keeper', async () => {
    const raw = localStorage.getItem(key)
    const { round } = receipt
    let phase = 'accepted'
    mocks.recover.mockImplementation(async (_client, _descriptor, _order, report) => {
      report({ phase, round, drand: 'evmnet' })
    })
    const action = resumeTable(wallet, vi.fn(), orderTxid)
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
    mocks.recover.mockResolvedValue(receipt)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(action).resolves.toEqual(receipt)
    expect(localStorage.getItem(key)).toBeNull()
  })

  it('does not send a settlement while the operator still cannot confirm admission', async () => {
    mocks.recover.mockImplementation(async (_client, _descriptor, _order, report) => {
      report({ phase: 'accepted', round: receipt.round, drand: 'evmnet' })
    })
    const action = resumeTable(wallet, vi.fn(), orderTxid)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(mocks.step).not.toHaveBeenCalled()
    expect(mocks.connect).toHaveBeenCalledOnce()
    expect(localStorage.getItem(key)).toBeTruthy()
    mocks.recover.mockResolvedValue(receipt)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(action).resolves.toEqual(receipt)
    expect(observer.dispose).toHaveBeenCalledOnce()
    expect(localStorage.getItem(key)).toBeNull()
  })
})

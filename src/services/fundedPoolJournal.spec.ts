import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Wallet } from '@arkade-os/sdk'
import { reconcilePoolHolds, stageWithWalletHold, stageId, fundedPoolContextKey, releaseFundedPoolInput, reserveFundedPoolInput, reserveFundedPoolInputs, restorePoolHolds } from './fundedPoolJournal'
import { restorePoolInputRenewalHolds } from './fundedPoolInputRenewal'
import { savedLiquidityStages } from './beaconLiquidity'
import { savedWagerStages } from './beaconTable'

vi.mock('./fundedPoolInputRenewal', () => ({ restorePoolInputRenewalHolds: vi.fn(), releaseTerminalRenewals: vi.fn() }))
vi.mock('./beaconLiquidity', () => ({ savedLiquidityStages: vi.fn(() => []) }))
vi.mock('./beaconTable', () => ({ savedWagerStages: vi.fn(() => []) }))

const context = { publicKey: 'aa'.repeat(32), network: 'regtest', operatorUrl: 'http://localhost:37770' }
const first = { txid: '11'.repeat(32), vout: 0 }
const second = { txid: '22'.repeat(32), vout: 1 }

function fixture() {
  const reserveVtxos = vi.fn((outpoints: typeof first[]) => ({ outpoints, release: vi.fn() }))
  return { wallet: { reserveVtxos } as unknown as Wallet, reserveVtxos }
}

beforeEach(() => vi.clearAllMocks())

describe('Arcade wallet input holds', () => {
  it('retains the same reservation if resume repeats, rejecting changed inputs', () => {
    const { wallet, reserveVtxos } = fixture()
    const reservation = reserveFundedPoolInputs(wallet, 'wager', [first, second])
    expect(reserveFundedPoolInputs(wallet, 'wager', [{ ...first }, { ...second }])).toBe(reservation)
    expect(() => reserveFundedPoolInput(wallet, 'wager', first)).toThrow(/does not match/)
    expect(() => reserveFundedPoolInputs(wallet, 'wager', [second, first])).toThrow(/does not match/)
    expect(reserveVtxos).toHaveBeenCalledExactlyOnceWith([first, second])
  })

  it('isolates holds by wallet and releases each hold once', () => {
    const { wallet } = fixture()
    const other = fixture().wallet
    const reservation = reserveFundedPoolInput(wallet, 'wager', first)
    const otherReservation = reserveFundedPoolInput(other, 'wager', second)
    releaseFundedPoolInput(wallet, 'wager')
    releaseFundedPoolInput(wallet, 'wager')
    expect(reservation.release).toHaveBeenCalledTimes(1)
    expect(otherReservation.release).not.toHaveBeenCalled()
    expect(reserveFundedPoolInput(wallet, 'wager', second)).not.toBe(reservation)
  })

  it('ignores a late release for a replaced handle under the same reservation name', () => {
    const { wallet } = fixture()
    const old = reserveFundedPoolInputs(wallet, 'same', [first, second])
    releaseFundedPoolInput(wallet, 'same', old)
    const current = reserveFundedPoolInputs(wallet, 'same', [first, second])
    releaseFundedPoolInput(wallet, 'same', old)
    expect(reserveFundedPoolInputs(wallet, 'same', [first, second])).toBe(current)
    expect(current.release).not.toHaveBeenCalled()
    expect(old.release).toHaveBeenCalledOnce()
  })

  it('separates durable wallet contexts by identity, network and operator', () => {
    expect(new Set([
      context,
      { ...context, publicKey: 'bb'.repeat(32) },
      { ...context, network: 'mutinynet' },
      { ...context, operatorUrl: 'http://localhost:47770' },
    ].map(fundedPoolContextKey)).size).toBe(4)
  })

  it('replaces a stale stage without letting its delayed cleanup release the successor', async () => {
    const { wallet, reserveVtxos } = fixture()
    const key = 'slot'
    const a = { arkTxid: 'aa'.repeat(32), inputOutpoints: [first] }
    const b = { arkTxid: 'bb'.repeat(32), inputOutpoints: [second] }
    vi.mocked(savedWagerStages).mockReturnValueOnce([{ key, stage: a }])
    await restorePoolHolds(wallet, context)
    const initial = reserveVtxos.mock.results[0].value
    vi.mocked(savedWagerStages).mockReturnValueOnce([{ key, stage: b }])
    reconcilePoolHolds(wallet)
    expect(initial.release).toHaveBeenCalledOnce()
    expect(reserveVtxos).toHaveBeenLastCalledWith([second])
    const next = reserveVtxos.mock.results[1].value
    releaseFundedPoolInput(wallet, stageId(key, a))
    expect(next.release).not.toHaveBeenCalled()
    vi.mocked(savedWagerStages).mockReturnValueOnce([{ key, stage: { ...b, confirmed: true } }])
    reconcilePoolHolds(wallet)
    reconcilePoolHolds(wallet)
    expect(next.release).toHaveBeenCalledOnce()
  })

  it('keeps unresolved inputs through an unreadable journal or mismatched confirmation', async () => {
    const { wallet, reserveVtxos } = fixture()
    const stage = { arkTxid: 'aa'.repeat(32), inputOutpoints: [first] }
    vi.mocked(savedLiquidityStages).mockReturnValueOnce([{ key: 'lp', stage }])
    await restorePoolHolds(wallet, context)
    const hold = reserveVtxos.mock.results[0].value
    vi.mocked(savedWagerStages).mockImplementationOnce(() => { throw new Error('unreadable') })
    expect(() => reconcilePoolHolds(wallet)).toThrow('unreadable')
    vi.mocked(savedLiquidityStages).mockReturnValueOnce([{ key: 'lp', stage: { ...stage, inputOutpoints: [second], confirmed: true } }])
    expect(() => reconcilePoolHolds(wallet)).toThrow('does not match')
    vi.mocked(savedLiquidityStages).mockReturnValueOnce([{ key: 'lp', stage }])
    reconcilePoolHolds(wallet)
    expect(hold.release).not.toHaveBeenCalled()
    expect(reserveVtxos).toHaveBeenCalledOnce()
  })

  it('does not double-reserve a signing stage or release an unrelated draft and renewal', async () => {
    const { wallet, reserveVtxos } = fixture()
    await restorePoolHolds(wallet, context)
    const draft = reserveFundedPoolInput(wallet, 'lp:draft', first)
    const renewal = reserveFundedPoolInput(wallet, 'wallet-renew:quote:0', second)
    await stageWithWalletHold(wallet, 'order', async () => {
      vi.mocked(savedWagerStages).mockReturnValueOnce([{ key: 'order', stage: { arkTxid: 'aa'.repeat(32), inputOutpoints: [first] } }])
      reconcilePoolHolds(wallet)
      expect(reserveVtxos).toHaveBeenCalledTimes(2)
    })
    reconcilePoolHolds(wallet)
    expect(draft.release).not.toHaveBeenCalled()
    expect(renewal.release).not.toHaveBeenCalled()
  })

  it('restores renewal, liquidity and wager holds before returning', async () => {
    const { wallet } = fixture()
    const renewed = Promise.withResolvers<void>()
    vi.mocked(restorePoolInputRenewalHolds).mockReturnValueOnce(renewed.promise)
    const restored = restorePoolHolds(wallet, context)
    await vi.waitFor(() => expect(restorePoolInputRenewalHolds).toHaveBeenCalledWith(wallet, context))
    expect(savedLiquidityStages).not.toHaveBeenCalled()
    expect(savedWagerStages).not.toHaveBeenCalled()
    renewed.resolve()
    await restored
    expect(savedLiquidityStages).toHaveBeenCalledWith(context)
    expect(savedWagerStages).toHaveBeenCalledWith(context)
  })
})

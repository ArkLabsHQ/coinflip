import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Wallet } from '@arkade-os/sdk'
import { fundedPoolContextKey, releaseFundedPoolInput, reserveFundedPoolInput, reserveFundedPoolInputs, restorePoolHolds } from './fundedPoolJournal'
import { restorePoolInputRenewalHolds } from './fundedPoolInputRenewal'
import { restoreBeaconLiquidityHolds } from './beaconLiquidity'
import { restoreBeaconOrder } from './beaconTable'

vi.mock('./fundedPoolInputRenewal', () => ({ restorePoolInputRenewalHolds: vi.fn() }))
vi.mock('./beaconLiquidity', () => ({ restoreBeaconLiquidityHolds: vi.fn() }))
vi.mock('./beaconTable', () => ({ restoreBeaconOrder: vi.fn() }))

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

  it('separates durable wallet contexts by identity, network and operator', () => {
    expect(new Set([
      context,
      { ...context, publicKey: 'bb'.repeat(32) },
      { ...context, network: 'mutinynet' },
      { ...context, operatorUrl: 'http://localhost:47770' },
    ].map(fundedPoolContextKey)).size).toBe(4)
  })

  it('restores renewal, liquidity and wager holds before returning', async () => {
    const { wallet } = fixture()
    const renewed = Promise.withResolvers<void>()
    vi.mocked(restorePoolInputRenewalHolds).mockReturnValueOnce(renewed.promise)
    const restored = restorePoolHolds(wallet, context)
    await vi.waitFor(() => expect(restorePoolInputRenewalHolds).toHaveBeenCalledWith(wallet, context))
    expect(restoreBeaconLiquidityHolds).not.toHaveBeenCalled()
    expect(restoreBeaconOrder).not.toHaveBeenCalled()
    renewed.resolve()
    await restored
    expect(restoreBeaconLiquidityHolds).toHaveBeenCalledWith(wallet, context)
    expect(restoreBeaconOrder).toHaveBeenCalledWith(wallet, context)
  })
})

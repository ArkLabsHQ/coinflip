import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Wallet } from '@arkade-os/sdk'
import { lookupBeaconReceipt } from './beaconReceiptLookup'
import { indexedTableReceipt } from './beaconTable'

vi.mock('./beaconTable', () => ({ indexedTableReceipt: vi.fn() }))

const orderTxid = 'ab'.repeat(32)
const admission = { orderTxid, round: 34757129, slot: 1, code: 0, stakeSats: 500 }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('pending receipt lookup', () => {
  it('accepts a pending response without admission details and never surfaces a claimed win before settlement', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ status: 'pending' }))
      .mockResolvedValueOnce(Response.json({ status: 'pending', receipt: { payoutSats: 1000 },
        admission: { ...admission, roll: 0, payoutSats: 1000, result: 'heads' } }))
    vi.stubGlobal('fetch', fetch)
    expect(await lookupBeaconReceipt(orderTxid)).toEqual({ status: 'pending' })
    expect(await lookupBeaconReceipt(orderTxid.toUpperCase())).toEqual({ status: 'pending', admission })
  })

  it.each([{ orderTxid: 'cd'.repeat(32) }, { code: 192 }, { slot: 6 }, { stakeSats: 499 }, { round: 0 }])(
    'rejects inconsistent public admission metadata %j', async patch => {
      vi.stubGlobal('fetch', async () => Response.json({ status: 'pending', admission: { ...admission, ...patch } }))
      await expect(lookupBeaconReceipt(orderTxid)).rejects.toThrow()
    },
  )

  it('uses the wallet index even when the public API is offline', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.mocked(indexedTableReceipt).mockImplementationOnce(async (_wallet, _order, onAdmission) => {
      onAdmission?.(admission)
      return undefined
    })
    expect(await lookupBeaconReceipt(orderTxid, {} as Wallet)).toEqual({ status: 'pending', admission })
    expect(fetch).not.toHaveBeenCalled()
  })
})

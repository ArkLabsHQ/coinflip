import { QUICKNET } from '@arkade-os/spellbook/quicknet-clock'
import { EVMNET, timeOfRound } from '@arkade-os/spellbook/evmnet-clock'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Wallet } from '@arkade-os/sdk'
import { lookupBeaconReceipt, ReceiptLookupUnavailable } from './beaconReceiptLookup'
import { indexedTableReceipt } from './beaconTable'

vi.mock('./beaconTable', () => ({ indexedTableReceipt: vi.fn() }))

const orderTxid = 'ab'.repeat(32)
const admission = { orderTxid, round: 34757129, slot: 1, code: 0, stakeSats: 500 }
const timeline = { headTxid: 'cc'.repeat(32), orderedAt: 1797074742, admittedAt: 1797074746 }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('pending receipt lookup', () => {
  it('distinguishes transient transport failures from malformed receipt reports', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockRejectedValueOnce(new TypeError('network failed'))
      .mockResolvedValueOnce(Response.json({ status: 'pending', admission: { ...admission, stakeSats: -1 } }))
    vi.stubGlobal('fetch', fetch)
    await expect(lookupBeaconReceipt(orderTxid)).rejects.toBeInstanceOf(ReceiptLookupUnavailable)
    await expect(lookupBeaconReceipt(orderTxid)).rejects.toBeInstanceOf(ReceiptLookupUnavailable)
    await expect(lookupBeaconReceipt(orderTxid)).rejects.not.toBeInstanceOf(ReceiptLookupUnavailable)
  })

  it('does not convert a cancelled receipt read into a transient error', async () => {
    const controller = new AbortController()
    controller.abort()
    vi.stubGlobal('fetch', vi.fn(async (_input, options) => options.signal.throwIfAborted()))
    await expect(lookupBeaconReceipt(orderTxid, null, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })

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

  it('accepts a bounded proof candidate only for the admitted round and strips outcome fields', async () => {
    const drawProof = { version: 1, chainHash: QUICKNET.chainHash, round: admission.round, signature: 'aa'.repeat(48) }
    const candidate = { ...drawProof, payoutSats: 990, randomness: 'claimed' }
    vi.stubGlobal('fetch', async () => Response.json({
      status: 'pending', admission, timeline: { ...timeline, drawProof: candidate },
    }))
    const result = await lookupBeaconReceipt(orderTxid)
    expect(result.status === 'pending' && result.timeline?.drawProof).toEqual(drawProof)
    candidate.round++
    const mismatch = await lookupBeaconReceipt(orderTxid)
    expect(mismatch.status === 'pending' && mismatch.timeline?.drawProof).toBeUndefined()
  })

  it('derives the schedule from the round and excludes unverified fields from the timeline', async () => {
    vi.stubGlobal('fetch', async () => Response.json({
      status: 'pending', admission, timeline: { ...timeline, drawAt: 99, settledAt: 100, payoutSats: 990, proof: 'verified' },
    }))
    expect(await lookupBeaconReceipt(orderTxid)).toEqual({
      status: 'pending', admission, timeline: { ...timeline, round: admission.round, drawAt: 1797074751 },
    })
  })

  it('uses the admitted evmnet chain for the schedule and proof record', async () => {
    const drand = 'evmnet'
    const proof = { version: 1, chainHash: EVMNET.chainHash, round: admission.round, signature: 'aa'.repeat(64) }
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'pending', admission: { ...admission, drand },
        timeline: { ...timeline, drand, drawProof: proof, drawAt: 1 } }))
      .mockResolvedValueOnce(Response.json({ status: 'pending', admission,
        timeline: { ...timeline, drand, drawProof: proof } }))
    vi.stubGlobal('fetch', fetch)
    const found = await lookupBeaconReceipt(orderTxid)
    expect(found).toEqual({ status: 'pending', admission: { ...admission, drand },
      timeline: { ...timeline, drand, round: admission.round, drawAt: timeOfRound(admission.round), drawProof: proof } })
    await expect(lookupBeaconReceipt(orderTxid)).rejects.toThrow('Invalid wager timeline')
  })

  it('retains the specific game output of a transaction that paid a withdrawal', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ status: 'pending', admission, timeline: { ...timeline, headVout: 4 } }))
    await expect(lookupBeaconReceipt(orderTxid)).resolves.toMatchObject({ timeline: { headTxid: timeline.headTxid, headVout: 4 } })
  })

  it.each([{ headTxid: 'wrong' }, { headVout: 1 }, { headVout: 6 }, { headVout: '2' }, { orderedAt: 0 }, { admittedAt: '100' }, { orderedAt: 1.5 }])(
    'rejects malformed indexed dates and head IDs %j', async patch => {
      vi.stubGlobal('fetch', async () => Response.json({ status: 'pending', admission, timeline: { ...timeline, ...patch } }))
      await expect(lookupBeaconReceipt(orderTxid)).rejects.toThrow('Invalid wager timeline')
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

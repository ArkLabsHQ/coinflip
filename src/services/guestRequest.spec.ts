import { afterEach, describe, expect, it, vi } from 'vitest'
import { guestRequest } from './guestRequest'
import { publicState, readGuestTable } from './beaconMarket'
import { lookupBeaconReceipt } from './beaconReceiptLookup'

const url = '/api/beacon'
const id = 'a'.repeat(64)
const offline = { status: 'unconfigured', descriptor: null, snapshot: null, recent: [] }

function stage(path: string, response?: Response, expires = performance.now() + 3000) {
  window.coinflipInitial = new Map([[path, { expires, result: Promise.resolve(response) }]])
}

afterEach(() => {
  delete window.coinflipInitial
  vi.unstubAllGlobals()
})

describe('Initial public requests', () => {
  it('lets only the first guest consume the state response and keeps connected reads fresh', async () => {
    stage(url, Response.json(offline))
    const fetch = vi.fn(async () => Response.json({ ...offline, status: 'unavailable' }))
    vi.stubGlobal('fetch', fetch)
    expect(await publicState()).toMatchObject({ status: 'unavailable' })
    expect(await readGuestTable()).toMatchObject({ missingSnapshot: 'unconfigured' })
    expect(fetch).toHaveBeenCalledOnce()
    expect(await readGuestTable()).not.toHaveProperty('missingSnapshot', 'unconfigured')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenLastCalledWith(url, { signal: expect.any(AbortSignal), cache: 'no-store' })
  })

  it('consumes only the exact receipt URL and still checks the order', async () => {
    const fetch = vi.fn(async () => Response.json({ status: 'pending' }))
    vi.stubGlobal('fetch', fetch)
    stage(url + '/receipts/' + id, Response.json({ status: 'settled', receipt: { orderTxid: 'c'.repeat(64) } }))
    expect(await lookupBeaconReceipt('b'.repeat(64))).toEqual({ status: 'pending' })
    await expect(lookupBeaconReceipt(id)).rejects.toThrow('could not be verified')
    expect(fetch).toHaveBeenCalledOnce()
    expect(await lookupBeaconReceipt(id)).toEqual({ status: 'pending' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('does not reuse a completed snapshot after its deadline', async () => {
    const fresh = Response.json({ status: 'delayed' })
    const fetch = vi.fn().mockResolvedValue(fresh)
    vi.stubGlobal('fetch', fetch)
    stage(url, Response.json({ status: 'ready' }), performance.now() - 1)
    expect(await guestRequest(url)).toBe(fresh)
    expect(window.coinflipInitial?.has(url)).toBe(false)
  })

  it.each([undefined, new Response(null, { status: 503 })])('retries an early failure once', async response => {
    const fetch = vi.fn(async () => Response.json(offline))
    vi.stubGlobal('fetch', fetch)
    stage(url, response)
    expect(await readGuestTable()).toMatchObject({ missingSnapshot: 'unconfigured' })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('does not retry or publish an abandoned history request', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    stage(url + '/activity')
    const controller = new AbortController()
    const result = guestRequest(url + '/activity', controller.signal)
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
  })
})

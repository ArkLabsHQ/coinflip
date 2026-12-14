import { afterEach, describe, expect, it, vi } from 'vitest'
import { guestRequest, readRateLimit } from './guestRequest'
import { publicState, publicTableState, readGuestTable } from './beaconMarket'
import { lookupBeaconReceipt } from './beaconReceiptLookup'

const url = '/api/beacon'
const id = 'a'.repeat(64)
const offline = { status: 'unconfigured', descriptor: null, snapshot: null, recent: [] }

it('honors provider rate limits in milliseconds without treating generic outages as a cooldown', () => {
  const before = Date.now()
  const busy = Object.assign(new Error('busy'), { status: 429, retryAfterMs: 12001 })
  expect(readRateLimit(new Error('index unavailable', { cause: busy }))?.retryAt).toBeGreaterThanOrEqual(before + 13000)
  expect(readRateLimit(Object.assign(new Error(), { status: 429 }))?.retryAt).toBeGreaterThanOrEqual(before + 10000)
  expect(readRateLimit(Object.assign(new Error(), { status: 503 }))).toBeUndefined()
  expect(readRateLimit(Object.assign(new Error(), { status: 404, retryAfterMs: 12000 }))).toBeUndefined()
})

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

  it('shares an in-flight table display read and lets a manual read bypass it', async () => {
    const loading = Promise.withResolvers<Response>()
    const fetch = vi.fn().mockReturnValueOnce(loading.promise)
      .mockImplementation(async () => Response.json({ ...offline, status: 'unavailable' }))
    vi.stubGlobal('fetch', fetch)
    const guest = readGuestTable()
    const wallet = publicTableState()
    expect(fetch).toHaveBeenCalledOnce()
    expect(await publicTableState(true)).toMatchObject({ status: 'unavailable' })
    expect(fetch).toHaveBeenCalledTimes(2)
    loading.resolve(Response.json(offline))
    expect(await guest).toMatchObject({ missingSnapshot: 'unconfigured' })
    expect(await wallet).toEqual(offline)
  })

  it.each(['17', 'Mon, 14 Dec 2026 12:00:17 GMT'])('reads a prefetched rate limit without reissuing the request (%s)', async after => {
    const now = new Date('2026-12-14T12:00:00Z').getTime()
    const time = vi.spyOn(Date, 'now').mockReturnValue(now)
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    try {
      stage(url, new Response(null, { status: 429, headers: { 'Retry-After': after } }))
      await expect(readGuestTable()).rejects.toMatchObject({ retryAt: now + 17_000 })
      expect(fetch).not.toHaveBeenCalled()
    } finally { time.mockRestore() }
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

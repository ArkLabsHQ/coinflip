// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { guestRequest } from './guestRequest'

it('fetches a fresh table in Node without a browser prefetch', async () => {
  const url = 'http://localhost/api/beacon'
  const response = Response.json({ status: 'ready' })
  const fetch = vi.fn().mockResolvedValue(response)
  vi.stubGlobal('fetch', fetch)
  try {
    expect(await guestRequest(url)).toBe(response)
    expect(fetch).toHaveBeenCalledExactlyOnceWith(url, { cache: 'no-store', signal: expect.any(AbortSignal) })
  } finally {
    vi.unstubAllGlobals()
  }
})

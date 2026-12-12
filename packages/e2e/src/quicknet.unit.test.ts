import {
  QUICKNET, fetchRound, futureRound, quicknetRandomness, roundAt, timeOfRound, verifyQuicknet,
} from 'arkade-coinflip/dist/beacon/index.js'

const published = {
  round: 34739869,
  signature: 'b4e8d7936bbd0a2b935855bc4bff29855c95ad2e4ec86d19474f959e518af12227cbf88be4cdd70c22d7752ed4e22438',
  randomness: 'b094366724aaa3f95d3d5ece2e7734615fed4a115bf3ba75510cdada9e30d6ce',
}

describe('drand Quicknet', () => {
  it('uses the pinned three-second schedule and selects rounds strictly after the requested cutoff', () => {
    const start = timeOfRound(1)
    const scheduled = timeOfRound(published.round)
    expect(start).toBe(QUICKNET.genesis)
    expect(roundAt(start - 1)).toBe(0)
    expect(roundAt(scheduled - 1)).toBe(published.round - 1)
    expect(roundAt(scheduled)).toBe(published.round)
    expect(roundAt(scheduled + 2)).toBe(published.round)
    expect(futureRound(scheduled - 2, 1)).toBe(published.round)
    expect(futureRound(scheduled - 2, 2)).toBe(published.round + 1)
    expect(() => timeOfRound(0)).toThrow(/round/)
    expect(() => timeOfRound(Number.MAX_SAFE_INTEGER)).toThrow(/round/)
    expect(() => futureRound(scheduled, -1)).toThrow(/lead time/)
  })

  it('verifies a published Quicknet signature and derives its randomness locally', () => {
    expect(verifyQuicknet(published.round, published.signature)).toBe(true)
    expect(Buffer.from(quicknetRandomness(published.signature)).toString('hex')).toBe(published.randomness)
    expect(verifyQuicknet(published.round + 1, published.signature)).toBe(false)
    expect(verifyQuicknet(0, published.signature)).toBe(false)
    expect(verifyQuicknet(published.round, 'c0' + '00'.repeat(47))).toBe(false)
    expect(verifyQuicknet(published.round, 'g0'.repeat(48))).toBe(false)
    expect(verifyQuicknet(published.round, published.signature.slice(2))).toBe(false)
    const uncompressed = Buffer.from(published.signature, 'hex')
    uncompressed[0] ^= 0x80
    expect(verifyQuicknet(published.round, uncompressed)).toBe(false)
  })

  it('accepts the first valid proof and cancels outstanding relay requests', async () => {
    const blockedRelay = 'https://slow.example'
    const forgedRelay = 'https://invalid.example'
    const validRelay = 'https://valid.example/'
    const halted = jest.fn()
    const fetch = jest.fn(async (url: string | URL | Request, options?: RequestInit): Promise<Response> => {
      if (String(url).startsWith(blockedRelay)) {
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            halted()
            reject(options.signal?.reason)
          }, { once: true })
        })
      }
      if (String(url).startsWith(forgedRelay)) {
        return Response.json({ ...published, round: published.round + 1 })
      }
      return Response.json({ ...published, randomness: 'untrusted' })
    })
    await expect(fetchRound(published.round, {
      fetch, relays: [blockedRelay, forgedRelay, validRelay],
    })).resolves.toEqual(published)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(fetch.mock.calls[2][0]).toBe(`${validRelay}${QUICKNET.chainHash}/public/${published.round}`)
    expect(halted).toHaveBeenCalledTimes(1)
  })

  it('rejects relay results without a valid proof for the requested round', async () => {
    const fetch = jest.fn().mockResolvedValue(Response.json({ ...published, signature: '00'.repeat(48) }))
    await expect(fetchRound(published.round, {
      fetch, relays: ['https://invalid.example'],
    })).rejects.toThrow(`No verified Quicknet proof for round ${published.round}`)
    await expect(fetchRound(1, { fetch, signal: AbortSignal.abort(new Error('stopped')) })).rejects.toThrow('stopped')
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

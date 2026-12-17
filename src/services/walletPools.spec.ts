import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readWalletPool, readHistoryVault, rememberHistoryVault } from './walletPools'
import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'
import policy from './mutinynet.json'
import { MUTINYNET_PARTIAL_FILL } from './mutinynet'

const request = vi.fn<typeof fetch>()
const descriptor = { network: 'regtest', beacon: { games: 2, elasticDirect: 1 } }
const rateLimited = (retryAfter?: string) => new Response(null, {
  status: 429,
  headers: retryAfter === undefined ? undefined : { 'Retry-After': retryAfter },
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', request)
})

afterEach(() => {
  request.mockReset()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('wallet pool identity', () => {
  it('reuses the pinned identity for Activity without caching the current head', async () => {
    const vault = { ...descriptor, network: 'mutinynet', operatorUrl: policy.operator,
      beacon: { ...descriptor.beacon, partialFill: MUTINYNET_PARTIAL_FILL },
      bootstrapTxid: policy.activations.elastic, shareAssetId: policy.shareAssets.elastic,
      controlAssetId: policy.shareAssets.elastic.slice(0, 64) + '0000' } as PoolGameDescriptor
    rememberHistoryVault({ ...vault, bootstrapTxid: '12'.repeat(32) })
    rememberHistoryVault({ ...vault, controlAssetId: policy.shareAssets.elastic.slice(0, 64) + '0200' })
    request.mockResolvedValueOnce(Response.json({ descriptor: vault, snapshot: { phase: 'idle' } }))
    expect(await readHistoryVault('mutinynet')).toEqual(vault)
    expect(request).toHaveBeenCalledOnce()
    request.mockReset().mockResolvedValueOnce(rateLimited('60'))
    expect(await readHistoryVault('mutinynet')).toEqual(vault)
    expect(request).not.toHaveBeenCalled()
    await expect(readWalletPool('mutinynet')).rejects.toThrow('Pool information unavailable')
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/beacon', expect.anything())
  })

  it('rejects a mismatched wallet network or non-elastic vault', async () => {
    request.mockResolvedValueOnce(Response.json({ descriptor }))
      .mockResolvedValueOnce(Response.json({ descriptor: { network: 'regtest', beacon: { games: 2 } } }))
    expect(await readWalletPool('mutinynet')).toBeUndefined()
    expect(await readWalletPool('regtest')).toBeUndefined()
  })
})

describe('wallet pool rate limits', () => {
  it('retries a rate-limited pool read after the advertised delay within the original timeout', async () => {
    request.mockResolvedValueOnce(rateLimited('2')).mockResolvedValueOnce(Response.json({ descriptor }))
    const pool = readWalletPool('regtest')
    await vi.advanceTimersByTimeAsync(1_999)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pool).toEqual(descriptor)
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[0][0]).toBe('/api/beacon')
    expect(request.mock.calls[1]).toEqual(request.mock.calls[0])
    expect(request.mock.calls[1][1]?.cache).toBe('no-store')
  })

  it('honors an HTTP-date Retry-After', async () => {
    vi.setSystemTime(new Date('2026-12-14T13:00:00Z'))
    request.mockResolvedValueOnce(rateLimited('Mon, 14 Dec 2026 13:00:03 GMT')).mockResolvedValueOnce(Response.json({ descriptor }))
    const pools = readWalletPool('regtest')
    await vi.advanceTimersByTimeAsync(2_999)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pools).toEqual(descriptor)
  })

  it('tries only once when rate limited again and there is no Retry-After', async () => {
    request.mockImplementation(async () => rateLimited())
    const result = expect(readWalletPool('regtest')).rejects.toThrow('Pool information unavailable')
    await vi.advanceTimersByTimeAsync(1_000)
    await result
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('uses the time remaining in the original read budget', async () => {
    request.mockImplementation(async () => new Promise(resolve => setTimeout(() => resolve(rateLimited('2')), 5_000)))
    const result = expect(readWalletPool('regtest')).rejects.toThrow('Pool information unavailable')
    await vi.advanceTimersByTimeAsync(5_000)
    await result
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('cancels the delay when the caller leaves the wallet view', async () => {
    request.mockResolvedValueOnce(rateLimited('2'))
    const controller = new AbortController()
    const pools = readWalletPool('regtest', controller.signal)
    const result = expect(pools).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(1_000)
    controller.abort()
    await result
    await vi.advanceTimersByTimeAsync(2_000)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('does not retry unrelated HTTP failures', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await expect(readWalletPool('regtest')).rejects.toThrow('Pool information unavailable')
    expect(request).toHaveBeenCalledTimes(1)
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { discoverWalletPools, readWalletPool, readWalletPools, rememberHistoryVault } from './walletPools'
import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'
import policy from './mutinynet.json'

const request = vi.fn<typeof fetch>()
const registry = () => Response.json({ lanes: ['primary', 'north'] })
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

describe('wallet pool rate limits', () => {
  it('reuses pinned vault identities for older Activity pages without reusing balances or live status', async () => {
    const vault = (txid: string) => ({ network: 'mutinynet', operatorUrl: policy.operator,
      bootstrapTxid: txid, beacon: { games: 2 } } as PoolGameDescriptor)
    rememberHistoryVault('direct', vault(policy.activations.north))
    rememberHistoryVault('primary', vault(policy.activations.primary))
    rememberHistoryVault('paired', vault(policy.activations.paired))
    request.mockImplementation(async path => {
      if (path === '/lanes/elastic/api/beacon') return Response.json({
        descriptor: { ...vault(policy.activations.elastic), beacon: { games: 2, elasticDirect: 1 } },
        snapshot: { phase: 'idle', activeCount: 4 },
      })
      if (path === '/lanes/direct/api/beacon') return Response.json({
        descriptor: vault(policy.activations.direct), snapshot: { phase: 'idle' },
      })
      return new Response(null, { status: 503 })
    })
    const first = await readWalletPools('mutinynet')
    expect(first.map(row => row.id)).toEqual(['primary', 'direct', 'paired', 'elastic'])
    expect(request).toHaveBeenCalledTimes(3)
    request.mockReset().mockImplementation(async () => rateLimited('60'))
    const next = await readWalletPools('mutinynet')
    expect(next).toEqual(first.map(row => ({ ...row, snapshot: null })))
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][0]).toBe('/lanes/north/api/beacon')
    expect(await readWalletPool('direct', 'mutinynet').catch(() => undefined)).toBeUndefined()
    expect(request.mock.calls[1][0]).toBe('/lanes/direct/api/beacon')
  })

  it('retries a rate-limited pool read after the advertised delay within the original timeout', async () => {
    const descriptor = { network: 'regtest', beacon: { games: 2 } }
    request.mockResolvedValueOnce(rateLimited('2')).mockResolvedValueOnce(Response.json({ descriptor }))
    const pool = readWalletPool('north', 'regtest')
    await vi.advanceTimersByTimeAsync(1_999)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pool).toEqual({ id: 'north', descriptor, snapshot: null })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[0][0]).toBe('/lanes/north/api/beacon')
    expect(request.mock.calls[1]).toEqual(request.mock.calls[0])
    expect(request.mock.calls[1][1]?.cache).toBe('no-store')
  })

  it('honors an HTTP-date Retry-After', async () => {
    vi.setSystemTime(new Date('2026-12-14T13:00:00Z'))
    request.mockResolvedValueOnce(rateLimited('Mon, 14 Dec 2026 13:00:03 GMT')).mockResolvedValueOnce(registry())
    const pools = discoverWalletPools()
    await vi.advanceTimersByTimeAsync(2_999)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pools).toEqual({ ids: ['primary', 'north'], complete: true })
  })

  it('tries only once when rate limited again and there is no Retry-After', async () => {
    request.mockImplementation(async () => rateLimited())
    const pools = discoverWalletPools()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await pools).toEqual({ ids: ['primary'], complete: false })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('uses the time remaining in the original read budget', async () => {
    request.mockImplementation(async () => new Promise(resolve => setTimeout(() => resolve(rateLimited('2')), 5_000)))
    const pools = discoverWalletPools()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await pools).toEqual({ ids: ['primary'], complete: false })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('cancels the delay when the caller leaves the wallet view', async () => {
    request.mockResolvedValueOnce(rateLimited('2'))
    const controller = new AbortController()
    const pools = discoverWalletPools(controller.signal)
    const result = expect(pools).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(1_000)
    controller.abort()
    await result
    await vi.advanceTimersByTimeAsync(2_000)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('does not retry unrelated HTTP failures', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 503 }))
    expect(await discoverWalletPools()).toEqual({ ids: ['primary'], complete: false })
    expect(request).toHaveBeenCalledTimes(1)
  })
})

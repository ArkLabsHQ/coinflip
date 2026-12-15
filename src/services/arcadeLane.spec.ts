import { afterEach, describe, expect, it, vi } from 'vitest'
import policy from './mutinynet.json'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('hosted vault selection', () => {
  it.each([
    ['/', 'paired', '', false],
    ['/pool', 'paired', '', false],
    ['/lanes/paired/pool', 'paired', '/lanes/paired', false],
    ['/lanes/direct/pool', 'direct', '/lanes/direct', true],
    ['/lanes/primary/pool', 'primary', '/lanes/primary', true],
    ['/lanes/north/', 'north', '/lanes/north', true],
  ] as const)('binds %s to the correct journal and requests', async (pathname, id, prefix, archive) => {
    vi.stubGlobal('location', { hostname: policy.site, pathname })
    const lane = await import('./arcadeLane')
    expect(lane.poolId).toBe(id)
    expect(lane.arcadeApi).toBe(prefix)
    expect(lane.arcadeBase).toBe(prefix + '/')
    expect(lane.archivedPool).toBe(archive)
    expect(lane.poolLink('paired', '/pool')).toBe('/pool')
    expect(lane.poolLink('direct', '/pool')).toBe('/lanes/direct/pool')
    expect(lane.poolLink('primary', '/pool')).toBe('/lanes/primary/pool')
    expect(() => lane.poolFromPath('/lanes/unpinned/')).toThrow()
    const { discoverWalletPools } = await import('./walletPools')
    expect((await discoverWalletPools()).ids).toEqual(['paired', 'primary', 'north', 'direct'])
  })

  it('leaves other hosts multi-pool', async () => {
    vi.stubGlobal('location', { hostname: 'localhost', pathname: '/pool' })
    const lane = await import('./arcadeLane')
    expect(lane.poolId).toBe('primary')
    expect(lane.directOnly).toBe(false)
    expect(lane.poolLink('direct', '/pool')).toBe('/lanes/direct/pool')
  })

  it('keeps elastic read-only on the hosted site until it has its own verified activation', async () => {
    vi.stubGlobal('location', { hostname: policy.site, pathname: '/lanes/elastic/pool' })
    const lane = await import('./arcadeLane')
    expect(lane.arcadeApi).toBe('/lanes/elastic')
    expect(lane.archivedPool).toBe(!Object.hasOwn(policy.activations, 'elastic'))
    expect(lane.poolFromPath('/')).toBe('paired')
  })
})

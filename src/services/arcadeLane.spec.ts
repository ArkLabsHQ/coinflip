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
    ['/lanes/elastic/pool', 'elastic', '/lanes/elastic', false],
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
    expect(lane.hostedPools).toEqual(['paired', 'elastic'])
    expect(lane.poolLink('elastic', '/how-it-works')).toBe('/lanes/elastic/how-it-works')
    expect(lane.poolLink('direct', '/pool')).toBe('/lanes/direct/pool')
    expect(lane.poolLink('primary', '/pool')).toBe('/lanes/primary/pool')
    expect(() => lane.poolFromPath('/lanes/unpinned/')).toThrow()
    const { discoverWalletPools } = await import('./walletPools')
    expect((await discoverWalletPools()).ids).toEqual(['paired', 'primary', 'north', 'direct', 'elastic'])
  })

  it('leaves other hosts multi-pool', async () => {
    vi.stubGlobal('location', { hostname: 'localhost', pathname: '/pool' })
    const lane = await import('./arcadeLane')
    expect(lane.poolId).toBe('primary')
    expect(lane.directOnly).toBe(false)
    expect(lane.poolLink('direct', '/pool')).toBe('/lanes/direct/pool')
  })

  it('keeps elastic read-only if its verified activation is removed', async () => {
    const activations = { ...policy.activations } as Partial<typeof policy.activations>
    delete activations.elastic
    vi.doMock('./mutinynet.json', () => ({ default: { ...policy, activations } }))
    vi.stubGlobal('location', { hostname: policy.site, pathname: '/lanes/elastic/pool' })
    const lane = await import('./arcadeLane')
    vi.doUnmock('./mutinynet.json')
    expect(lane.arcadeApi).toBe('/lanes/elastic')
    expect(lane.hostedPools).toEqual(['paired'])
    expect(lane.archivedPool).toBe(true)
    expect(lane.poolFromPath('/')).toBe('paired')
  })
})

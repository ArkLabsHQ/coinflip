import { afterEach, describe, expect, it, vi } from 'vitest'
import policy from './mutinynet.json'
import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('hosted vault selection', () => {
  it.each([
    ['/', 'elastic', '', false],
    ['/pool', 'elastic', '', false],
    ['/lanes/paired/pool', 'paired', '/lanes/paired', true],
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
    expect(lane.poolLink('paired', '/pool')).toBe('/lanes/paired/pool')
    expect(lane.poolLink('elastic', '/pool')).toBe('/pool')
    expect(lane.poolLink('elastic', '/how-it-works')).toBe('/how-it-works')
    expect(lane.poolLink('direct', '/pool')).toBe('/lanes/direct/pool')
    expect(lane.poolLink('primary', '/pool')).toBe('/lanes/primary/pool')
    expect(() => lane.poolFromPath('/lanes/unpinned/')).toThrow()
    const { discoverWalletPools } = await import('./walletPools')
    expect((await discoverWalletPools()).ids).toEqual(['elastic'])
  })

  it('leaves other hosts multi-pool', async () => {
    vi.stubGlobal('location', { hostname: 'localhost', pathname: '/pool' })
    const lane = await import('./arcadeLane')
    expect(lane.poolId).toBe('primary')
    expect(lane.hostedArcade).toBe(false)
    expect(lane.poolLink('direct', '/pool')).toBe('/lanes/direct/pool')
  })

  it('never promotes an archived pool if the active pin is missing', async () => {
    const activations = { ...policy.activations } as Partial<typeof policy.activations>
    delete activations.elastic
    vi.doMock('./mutinynet.json', () => ({ default: { ...policy, activations } }))
    vi.stubGlobal('location', { hostname: policy.site, pathname: '/' })
    const lane = await import('./arcadeLane')
    const { acceptsDeployment } = await import('./mutinynet')
    vi.doUnmock('./mutinynet.json')
    expect(lane.poolId).toBe('elastic')
    expect(acceptsDeployment({ network: 'mutinynet', operatorUrl: policy.operator,
      bootstrapTxid: policy.activations.paired, beacon: { pairedDirect: 1 } } as PoolGameDescriptor, lane.poolId)).toBe(false)
    expect(() => lane.poolFromPath('/lanes/elastic/pool')).toThrow()
  })
})

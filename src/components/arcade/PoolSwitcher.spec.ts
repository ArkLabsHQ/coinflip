import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from 'vue'
import { poolFromPath, poolLink, poolPrefix } from '@/services/arcadeLane'
import { otherPoolsKey, type OtherPools } from '@/services/otherPools'
import PoolSwitcher from './PoolSwitcher.vue'

vi.mock('vue-router', () => ({ useRoute: () => ({ path: '/', query: { game: 'dice' } }) }))
afterEach(() => vi.unstubAllGlobals())

describe('Independent pool selection', () => {
  it('keeps the original paths and switches only the game or pool page', () => {
    expect(poolFromPath('/pool')).toBe('primary')
    expect(poolFromPath('/lanes/north-1/pool')).toBe('north-1')
    expect(poolLink('north-1', '/pool', 'dice')).toBe('/lanes/north-1/pool')
    expect(poolLink('primary', '/', 'dice')).toBe('/?game=dice')
    expect(poolLink('north-1', '/', 'dice&wallet=open')).toBe('/lanes/north-1/?game=dice%26wallet%3Dopen')
    for (const id of ['../main', 'north?', 'North', 'west/drop', 'a'.repeat(25)]) {
      expect(() => poolPrefix(id)).toThrow()
    }
    expect(() => poolFromPath('/lanes/primary/pool')).toThrow()
  })

  it('offers a ready pool immediately even if a different pool never responds', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url === '/api/lanes') return Response.json({ lanes: ['primary', 'east', 'west'] })
      if (url === '/lanes/east/api/beacon') return new Promise<Response>(() => {})
      if (url !== '/lanes/west/api/beacon') throw new Error('Unexpected request')
      return Response.json({
        descriptor: { beacon: { games: 2 }, maxStakeBps: 2000, minHouseEdgeBps: 100 },
        snapshot: { navSats: '500000', supply: '1000000', readyForOperations: true, phase: 'idle' },
        recent: [],
      })
    })
    vi.stubGlobal('fetch', fetch)
    const container = document.createElement('div')
    const app = createApp(PoolSwitcher)
    app.mount(container)
    try {
      const west = () => container.querySelector('[data-pool="west"]')
      await vi.waitFor(() => expect(west()?.textContent).toContain('Open'))
      expect(west()?.getAttribute('href')).toBe('/lanes/west/?game=dice')
      expect(container.querySelector('[data-pool="east"]')?.textContent).toContain('Checking')
      expect(container.querySelector('[data-pool="primary"]')?.getAttribute('href')).toBeNull()
      expect(fetch).toHaveBeenCalledTimes(3)
    } finally { app.unmount() }
  })

  it('keeps paused pools reachable without offering them for new wagers', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/lanes') return Response.json({ lanes: ['primary', 'east', 'west'] })
      if (!['/lanes/east/api/beacon', '/lanes/west/api/beacon'].includes(url)) throw new Error('Unexpected request')
      return Response.json({
        descriptor: { controlAssetId: 'test', beacon: { games: 2, admissionProof: 1 }, maxStakeBps: 2000, minHouseEdgeBps: 100 },
        snapshot: { navSats: '500000', supply: '1000000', readyForOperations: true, phase: 'idle' },
        admissionPause: url.includes('east') ? 'recovery-only' : 'unsupported-proof',
        recent: [],
      })
    }))
    const pools: OtherPools = {}
    const container = document.createElement('div')
    const app = createApp(PoolSwitcher).provide(otherPoolsKey, pools)
    app.mount(container)
    try {
      const east = () => container.querySelector('[data-pool="east"]')
      const west = () => container.querySelector('[data-pool="west"]')
      await vi.waitFor(() => {
        expect(east()?.textContent).toContain('Recovery only')
        expect(west()?.textContent).toContain('Paused')
      })
      expect(east()?.getAttribute('href')).toBe('/lanes/east/?game=dice')
      expect(west()?.getAttribute('href')).toBe('/lanes/west/?game=dice')
      expect(pools).toEqual({})
    } finally { app.unmount() }
  })
})

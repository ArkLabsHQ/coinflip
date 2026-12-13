import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from 'vue'
import { poolFromPath, poolLink, poolPrefix } from '@/services/arcadeLane'
import { otherPoolsKey, type OtherPools } from '@/services/otherPools'
import PoolSwitcher from './PoolSwitcher.vue'

vi.mock('vue-router', () => ({ useRoute: () => ({ path: '/', query: { game: 'dice' } }) }))
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function readyPool(admissionProof?: 1, id = 'pool') {
  return Response.json({
    descriptor: { operatorUrl: 'https://operator.test', network: 'mutinynet', controlAssetId: id + '-control',
      shareAssetId: id + '-shares', beacon: { games: 2, admissionProof }, maxStakeBps: 2000, minHouseEdgeBps: 100 },
    snapshot: { navSats: '500000', supply: '1000000', readyForOperations: true, phase: 'idle' },
    recent: [],
  })
}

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
      return readyPool()
    })
    vi.stubGlobal('fetch', fetch)
    const container = document.createElement('div')
    const app = createApp(PoolSwitcher)
    app.mount(container)
    try {
      const west = () => container.querySelector('[data-pool="west"]')
      await vi.waitFor(() => expect(west()?.textContent).toContain('Review'))
      expect(west()?.getAttribute('href')).toBe('/lanes/west/?game=dice')
      expect(container.querySelector('[data-pool="east"]')?.textContent).toContain('Checking')
      expect(container.querySelector('[data-pool="primary"]')?.getAttribute('href')).toBeNull()
      expect(fetch).toHaveBeenCalledTimes(3)
    } finally { app.unmount() }
  })

  it('finds a guarded pool from a page that originally knew only Main', async () => {
    vi.useFakeTimers()
    let lanes = ['primary']
    const fetch = vi.fn(async (url: string) => {
      if (url === '/api/lanes') return Response.json({ lanes })
      if (url === '/lanes/north/api/beacon') return readyPool(1)
      throw new Error('Unexpected request')
    })
    vi.stubGlobal('fetch', fetch)
    const container = document.createElement('div')
    const app = createApp(PoolSwitcher)
    app.mount(container)
    try {
      await vi.advanceTimersByTimeAsync(29999)
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(container.querySelector('nav')).toBeNull()
      lanes = ['primary', 'north']
      await vi.advanceTimersByTimeAsync(1)
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/lanes', '/api/lanes', '/lanes/north/api/beacon'])
      const north = container.querySelector('[data-pool="north"]')
      expect(north?.textContent).toContain('Ready')
      expect(north?.getAttribute('href')).toBe('/lanes/north/?game=dice')
    } finally { app.unmount() }
  })

  it('keeps refreshing while discovery stalls and discards a late result for a removed pool', async () => {
    vi.useFakeTimers()
    let registryReads = 0
    let eastReads = 0
    let eastSignal: AbortSignal | undefined
    let finishDiscovery!: (value: Response) => void
    let finishEast!: (value: Response) => void
    const registry = new Promise<Response>(resolve => { finishDiscovery = resolve })
    const east = new Promise<Response>(resolve => { finishEast = resolve })
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/lanes') {
        if (++registryReads > 1) return registry
        return Response.json({ lanes: ['primary', 'east', 'west'] })
      }
      if (url === '/lanes/east/api/beacon') {
        if (++eastReads > 3) {
          eastSignal = init?.signal ?? undefined
          return east
        }
        return readyPool(1)
      }
      if (url === '/lanes/west/api/beacon') return readyPool(1)
      throw new Error('Unexpected request')
    })
    vi.stubGlobal('fetch', fetch)
    const pools: OtherPools = {}
    const container = document.createElement('div')
    const app = createApp(PoolSwitcher).provide(otherPoolsKey, pools)
    app.mount(container)
    try {
      await vi.advanceTimersByTimeAsync(36000)
      expect(registryReads).toBe(2)
      expect(fetch.mock.calls.filter(([url]) => url === '/lanes/west/api/beacon')).toHaveLength(4)
      expect(container.querySelector('[data-pool="east"]')?.textContent).toContain('Ready')
      expect(Object.keys(pools).sort()).toEqual(['east', 'west'])
      finishDiscovery(Response.json({ lanes: ['primary', 'west'] }))
      await vi.advanceTimersByTimeAsync(0)
      expect(eastSignal?.aborted).toBe(true)
      finishEast(readyPool(1))
      await vi.advanceTimersByTimeAsync(0)
      expect(container.querySelector('[data-pool="east"]')).toBeNull()
      expect(Object.keys(pools)).toEqual(['west'])
    } finally { app.unmount() }
  })

  it('stops polling when hidden and refreshes on visibility or network recovery', async () => {
    vi.useFakeTimers()
    let hidden = false
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
    const fetch = vi.fn(async (url: string) => {
      if (url === '/api/lanes') return Response.json({ lanes: ['primary', 'north'] })
      if (url === '/lanes/north/api/beacon') return readyPool(1)
      throw new Error('Unexpected request')
    })
    vi.stubGlobal('fetch', fetch)
    const pools: OtherPools = {}
    const container = document.createElement('div')
    const app = createApp(PoolSwitcher).provide(otherPoolsKey, pools)
    app.mount(container)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(Object.keys(pools)).toEqual(['north'])
      hidden = true
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(30000)
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(pools).toEqual({})
      expect(container.querySelector('[data-pool="north"]')?.getAttribute('href')).toBe('/lanes/north/?game=dice')
      hidden = false
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fetch).toHaveBeenCalledTimes(4)
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fetch).toHaveBeenCalledTimes(6)
      await vi.advanceTimersByTimeAsync(30000)
      expect(fetch).toHaveBeenCalledTimes(9)
    } finally { app.unmount() }
  })

  it('keeps a shared operator selectable without claiming readiness after proof rejection', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/lanes') return Response.json({ lanes: ['primary', 'east', 'west'] })
      if (url === '/lanes/west/api/beacon') return readyPool(1, 'west')
      const state = await readyPool(1, 'east').json()
      return Response.json({ ...state, status: 'paused', admissionPause: 'unsupported-proof' })
    }))
    const container = document.createElement('div')
    const app = createApp(PoolSwitcher)
    app.mount(container)
    try {
      const west = () => container.querySelector('[data-pool="west"]')
      await vi.waitFor(() => expect(west()?.textContent).toContain('Review'))
      expect(west()?.getAttribute('href')).toBe('/lanes/west/?game=dice')
    } finally { app.unmount() }
  })

  it('restores a sibling Ready label only when the worker verifies the funded rejection', async () => {
    vi.useFakeTimers()
    const batch = { txid: 'a'.repeat(64), round: 34_757_129 }
    const head = 'b'.repeat(64)
    let recovered = false
    class RecoveryWorker {
      static instances: RecoveryWorker[] = []
      sent?: { id: number; request: object }
      onmessage?: (event: { data: unknown }) => void
      constructor() { RecoveryWorker.instances.push(this) }
      postMessage(message: NonNullable<RecoveryWorker['sent']>) { this.sent = message }
      terminate() { /* No real worker. */ }
    }
    vi.stubGlobal('Worker', RecoveryWorker)
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/lanes') return Response.json({ lanes: ['primary', 'east', 'west'] })
      if (url === '/lanes/west/api/beacon') return readyPool(1, 'west')
      const east = await readyPool(1, 'east').json()
      return Response.json(recovered ? {
        ...east, snapshot: { ...east.snapshot, outpoint: { txid: head, vout: 0 } },
      } : { ...east, snapshot: null, rejectedBatch: batch })
    }))
    const container = document.createElement('div')
    const app = createApp(PoolSwitcher)
    app.mount(container)
    try {
      const west = () => container.querySelector('[data-pool="west"]')?.textContent
      await vi.advanceTimersByTimeAsync(0)
      expect(west()).toContain('Review')
      expect(RecoveryWorker.instances).toHaveLength(0)
      recovered = true
      await vi.advanceTimersByTimeAsync(12000)
      expect(west()).toContain('Review')
      expect(RecoveryWorker.instances).toHaveLength(1)
      const [worker] = RecoveryWorker.instances
      expect(worker?.sent?.request).toMatchObject({
        rejectedBatch: batch, snapshot: { outpoint: { txid: head, vout: 0 } },
      })
      worker?.onmessage?.({ data: { id: worker.sent?.id, result: 'verified' } })
      await vi.advanceTimersByTimeAsync(0)
      expect(west()).toContain('Ready')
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

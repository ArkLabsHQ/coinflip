import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import PoolActivity from './PoolActivity.vue'
import type { PoolEvidence } from '@/services/poolCheck'

let firstHead: string
let nextHead: string
let sequence = 0
const activity = (head: string) => ({
  head, initialSupply: '100000000000', supply: '100000000000', initialSats: '100000', depositsSats: '200', withdrawalsSats: '100', feesSats: '3',
  stakedSats: '500', paidSats: '750', gamePnlSats: '-250', lockedStakeSats: '550',
  events: Array.from({ length: 7 }, (_, index) => ({
    txid: (index + 1).toString(16).padStart(64, '0'),
    kind: index === 0 ? 'settlement' : 'deposit',
    round: index === 0 ? 34757129 : undefined,
    amountSats: index === 0 ? '-250' : '200',
    feeSats: index === 0 ? '0' : '1',
    stakeSats: index === 0 ? '500' : '0',
    payoutSats: index === 0 ? '750' : '0',
  })),
})

let dispose: (() => void) | undefined
function mount(waiting = false, firstPeer?: string, heads?: string[]) {
  const head = ref(waiting ? undefined : firstHead)
  const peer = ref(firstPeer)
  const games = ref(heads)
  const view = document.createElement('main')
  document.body.appendChild(view)
  const app = createApp({ render: () => {
    const evidence = games.value ? {
      descriptor: { controlAssetId: 'aa'.repeat(34) },
      gameSnapshots: games.value.map(txid => ({ outpoint: { txid, vout: 0 } })),
    } as PoolEvidence : peer.value ? {
      descriptor: { controlAssetId: 'aa'.repeat(34) },
      peerSnapshot: { outpoint: { txid: peer.value, vout: 0 } },
    } as PoolEvidence : undefined
    return h(PoolActivity, { head: head.value, supply: 100000000000n,
      navSats: head.value === nextHead ? 100300 : 99850, evidence })
  } })
  app.mount(view)
  dispose = () => { app.unmount(); view.remove() }
  return { head, peer, games, view }
}

beforeEach(() => {
  // The cache belongs to the document. Use new output IDs to isolate each case.
  firstHead = (++sequence).toString(16).padStart(64, '0')
  nextHead = (++sequence).toString(16).padStart(64, '0')
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Pool activity', () => {
  it('starts history with the snapshot and hides the response until its head arrives', async () => {
    const fetch = vi.fn(async () => Response.json(activity(firstHead)))
    vi.stubGlobal('fetch', fetch)
    const { head, view } = mount(true)
    expect(fetch).toHaveBeenCalledOnce()
    await nextTick()
    expect(view.querySelector('.pool-performance')).toBeNull()
    head.value = firstHead
    await vi.waitFor(() => expect(view.textContent).toContain('-250'))
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('invalidates an elastic report when only a game head changes, even with identical NAV', async () => {
    vi.useFakeTimers()
    const initial = ['a', 'b', 'c', 'd'].map(char => char.repeat(64))
    const changed = [...initial.slice(0, 3), 'e'.repeat(64)]
    const report = { ...activity(firstHead), gameHeads: initial, equitySats: '99850' }
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(report))
      .mockResolvedValueOnce(Response.json(report)).mockResolvedValueOnce(Response.json({ ...report, gameHeads: changed }))
    vi.stubGlobal('fetch', fetch)
    const { view, games } = mount(false, undefined, initial)
    await vi.advanceTimersByTimeAsync(1)
    expect(view.textContent).toContain('-250')
    games.value = changed
    await vi.advanceTimersByTimeAsync(1)
    expect(view.textContent).not.toContain('-250')
    expect(view.textContent).toContain('still syncing')
    await vi.advanceTimersByTimeAsync(400)
    expect(view.textContent).toContain('-250')
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('refetches once if the preloaded history is behind the snapshot', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(activity(nextHead)))
      .mockResolvedValueOnce(Response.json(activity(firstHead)))
    vi.stubGlobal('fetch', fetch)
    const { head, view } = mount(true)
    head.value = firstHead
    await vi.advanceTimersByTimeAsync(500)
    expect(view.textContent).toContain('-250')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('reuses history on a return visit only after the current snapshot matches', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(activity(firstHead)))
      .mockResolvedValueOnce(Response.json({ ...activity(nextHead), gamePnlSats: '200', paidSats: '300' }))
    vi.stubGlobal('fetch', fetch)
    const cold = mount()
    await vi.waitFor(() => expect(cold.view.textContent).toContain('-250'))
    dispose?.()

    const warm = mount(true)
    expect(warm.view.querySelector('.pool-performance')).toBeNull()
    expect(fetch).toHaveBeenCalledOnce()
    warm.head.value = firstHead
    await nextTick()
    expect(warm.view.textContent).toContain('-250')
    expect(fetch).toHaveBeenCalledOnce()

    warm.head.value = nextHead
    await nextTick()
    expect(warm.view.textContent).not.toContain('-250')
    await vi.waitFor(() => expect(warm.view.textContent).toContain('+200'))
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('refetches the unified activity when the second vault changes without changing equity', async () => {
    const firstPeer = 'ac'.repeat(32), secondPeer = 'bc'.repeat(32)
    const report = { ...activity(firstHead), siblingHead: firstPeer, equitySats: '99850' }
    const updated = Promise.withResolvers<Response>()
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(report)).mockReturnValueOnce(updated.promise)
    vi.stubGlobal('fetch', fetch)
    const { peer, view } = mount(false, firstPeer)
    await vi.waitFor(() => expect(view.textContent).toContain('-250'))
    peer.value = secondPeer
    await nextTick()
    expect(view.textContent).not.toContain('-250')
    updated.resolve(Response.json({ ...report, siblingHead: secondPeer, lockedStakeSats: '1000' }))
    await vi.waitFor(() => expect(view.textContent).toContain('-250'))
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('recovers from a transient 503 and a stale history at the same current head', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(activity(nextHead)))
      .mockResolvedValueOnce(Response.json(activity(firstHead)))
    vi.stubGlobal('fetch', fetch)
    const { view } = mount()
    await vi.advanceTimersByTimeAsync(500)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(view.querySelector('.performance-result')).toBeNull()
    await vi.advanceTimersByTimeAsync(1200)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(view.textContent).toContain('-250')
  })

  it('recovers from deployment gateway errors even after the initial backoff', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 504 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(Response.json(activity(firstHead)))
    vi.stubGlobal('fetch', fetch)
    const { view } = mount()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(view.querySelector('.performance-result')).toBeNull()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetch).toHaveBeenCalledTimes(5)
    expect(view.querySelector('.performance-result')?.textContent).toContain('-250')
  })

  it('resumes scheduled history for the same head after the tab becomes visible', async () => {
    vi.useFakeTimers()
    const pending = Promise.withResolvers<Response>()
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockReturnValueOnce(pending.promise)
    vi.stubGlobal('fetch', fetch)
    const { view } = mount()
    await vi.advanceTimersByTimeAsync(30)
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetch).toHaveBeenCalledOnce()
    expect(view.querySelector('.performance-result')).toBeNull()
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(fetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetch).toHaveBeenCalledTimes(2)
    pending.resolve(Response.json(activity(firstHead)))
    await vi.advanceTimersByTimeAsync(0)
    expect(view.querySelector('.performance-result')?.textContent).toContain('-250')
  })

  it('does not cache a wrong head and cancels its retry once a fresh snapshot replaces it', async () => {
    vi.useFakeTimers()
    const next = { ...activity(nextHead), gamePnlSats: '200', paidSats: '300' }
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(next)).mockResolvedValueOnce(Response.json(next))
    vi.stubGlobal('fetch', fetch)
    const { head, view } = mount(true)
    head.value = firstHead
    await vi.advanceTimersByTimeAsync(0)
    expect(view.querySelector('.performance-result')).toBeNull()
    head.value = nextHead
    await vi.advanceTimersByTimeAsync(3_000)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(view.textContent).toContain('+200')
  })

  it('bounds retries and cancels a scheduled retry on unmount or when hidden', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => new Response(null, { status: 503 }))
    vi.stubGlobal('fetch', fetch)
    const { view } = mount()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(fetch).toHaveBeenCalledTimes(5)
    view.querySelector('button')?.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(6)
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fetch).toHaveBeenCalledTimes(6)
    view.querySelector('button')?.click()
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(7)
    dispose?.()
    dispose = undefined
    await vi.advanceTimersByTimeAsync(20_000)
    expect(fetch).toHaveBeenCalledTimes(7)
  })

  it.each([{ paidSats: '749' }, { depositsSats: '750' }, { supply: '99999999999' }, { initialSupply: '0' }])('withholds inconsistent totals %j', async patch => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...activity(firstHead), ...patch })))
    const { view } = mount()
    await vi.waitFor(() => expect(view.textContent).toContain('Retry history'))
    expect(view.querySelector('.performance-result')).toBeNull()
  })

  it('shows game loss, flows and pending stakes separately, and pages recent details', async () => {
    const fetch = vi.fn(async () => Response.json(activity(firstHead)))
    vi.stubGlobal('fetch', fetch)
    const { view } = mount()
    await vi.waitFor(() => expect(view.textContent).toContain('-250'))
    expect(view.querySelector('.pool-price')?.textContent).toContain('0.9985 sats')
    expect(view.querySelector('.pool-price .is-loss')?.textContent).toBe('−0.15%')
    const totals = Array.from(view.querySelectorAll('dl:first-of-type dt'))
    expect(totals.find(item => item.textContent === 'Pending player stakes')?.nextElementSibling?.textContent).toBe('550 sats')
    expect(view.textContent).toContain('Fees kept by pool')
    expect(view.querySelector('summary')?.textContent).toContain('Round')
    expect(view.querySelector('details code')?.textContent).toBe(activity(firstHead).events[0].txid)
    expect(view.querySelectorAll('details')).toHaveLength(6)
    view.querySelector<HTMLButtonElement>('.activity-more')?.click()
    await nextTick()
    expect(view.querySelectorAll('details')).toHaveLength(7)
    expect(view.querySelector('.activity-more')).toBeNull()
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/beacon/activity', {
      cache: 'no-store', signal: expect.any(AbortSignal),
    })
  })

  it('preserves the direction of a gain below the smallest displayed percentage', async () => {
    const initialSupply = (100000n * 100000000000n / 99850n + 1n).toString()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...activity(firstHead), initialSupply })))
    const { view } = mount()
    await vi.waitFor(() => expect(view.querySelector('.pool-price .is-profit')?.textContent).toBe('Up <0.0001%'))
  })

  it('ignores a previous head even when its request resolves late', async () => {
    const late = Promise.withResolvers<Response>()
    const fetch = vi.fn().mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(Response.json({ ...activity(nextHead), gamePnlSats: '200', paidSats: '300' }))
    vi.stubGlobal('fetch', fetch)
    const { head, view } = mount()
    head.value = nextHead
    await vi.waitFor(() => expect(view.textContent).toContain('+200'))
    expect(view.querySelector('.pool-price .is-profit')?.textContent).toBe('+0.3%')
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
    late.resolve(Response.json(activity(firstHead)))
    await late.promise
    await nextTick()
    expect(view.querySelector('.performance-result')?.textContent).toContain('+200')
    expect(view.querySelector('.performance-result')?.textContent).not.toContain('-250')
  })

  it('offers retry for an unavailable or mismatched history and shows empty activity on recovery', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(activity(nextHead)))
      .mockResolvedValueOnce(Response.json({ ...activity(firstHead), events: [] }))
    vi.stubGlobal('fetch', fetch)
    const { view } = mount()
    const button = () => view.querySelector<HTMLButtonElement>('button')
    for (let attempts = 0; attempts < 2; attempts++) {
      await vi.advanceTimersByTimeAsync(0)
      expect(button()?.textContent).toBe('Retry history')
      expect(view.querySelector('.performance-result')).toBeNull()
      button()?.click()
      await nextTick()
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(view.textContent).toContain('No pool activity yet.')
    expect(fetch).toHaveBeenCalledTimes(3)
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { unavailable, type TableStatus } from '@/services/beaconMarket'
import PoolPosition from './PoolPosition.vue'

const requestCosts = vi.hoisted(() => vi.fn<typeof import('@/services/poolCheck').requestPositionCosts>(() => vi.fn()))
vi.mock('@/services/poolCheck', () => ({ requestPositionCosts: requestCosts }))

const head = 'aa'.repeat(32)
const lot = { txid: 'bb'.repeat(32), vout: 0, shares: 50n, ready: true }
function marketAt(txid: string, shareLots = [lot]): TableStatus {
  const poolEvidence = {
    descriptor: { network: 'regtest' },
    snapshot: { outpoint: { txid, vout: 0 }, navSats: '1000', supply: '100', phase: 'idle' },
  } as TableStatus['poolEvidence']
  return { ...unavailable, poolHead: txid, poolEvidence, navSats: 1000, supply: 100n, shareLots, withdrawalFeeBps: 75 }
}

let dispose: (() => void) | undefined
function mount(initial = marketAt(head)) {
  const market = ref(initial)
  const view = document.createElement('main')
  const app = createApp({ render: () => h(PoolPosition, { market: market.value, formatShares: String }) })
  app.mount(view)
  dispose = () => app.unmount()
  function click() { view.querySelector('button')!.click() }
  async function complete(result: Parameters<Parameters<typeof requestCosts>[2]>[0], index = 0) {
    requestCosts.mock.calls[index][2](result)
    await nextTick()
  }
  return { market, view, click, complete }
}

afterEach(() => {
  dispose?.()
  dispose = undefined
  requestCosts.mockClear()
})

describe('Pool position', () => {
  it('shows ownership, gross value, per-lot fee estimate and proceeds without requesting costs', () => {
    const { view } = mount()
    expect(view.querySelector('.casino-position-stats dd')?.textContent).toBe('50 shares')
    expect(view.textContent).toContain('500 sats before fees')
    expect(view.textContent).toMatch(/Pool ownership50\s?%/)
    expect(view.textContent).toContain('Estimated withdrawal fees4 sats')
    expect(view.textContent).toContain('Estimated proceeds496 sats')
    expect(view.textContent).toContain('1 redeemable lot')
    expect(view.querySelector('.position-pnl')).toBeNull()
    expect(requestCosts).not.toHaveBeenCalled()
  })

  it.each([[400n, '+96 sats'], [500n, '-4 sats'], [0n, '+496 sats']])('reports signed return for known cost %s', async (cost, pnl) => {
    const { market, view, click, complete } = mount()
    click()
    expect(requestCosts).toHaveBeenCalledExactlyOnceWith(market.value.poolEvidence, market.value.shareLots, expect.any(Function))
    await complete([cost])
    expect(view.querySelector('.position-cost')?.textContent).toBe(String(cost) + ' sats')
    expect(view.querySelector('.position-pnl')?.textContent?.trim()).toBe(pnl)
    market.value = marketAt(head)
    await nextTick()
    expect(view.querySelector('.position-pnl')?.textContent?.trim()).toBe(pnl)
  })

  it('shows coverage and withholds total cost and return when some acquisition costs are unknown', async () => {
    const { view, click, complete } = mount(marketAt(head, [lot, { ...lot, vout: 1 }]))
    click()
    await complete([300n, undefined])
    expect(view.textContent).toContain('Acquisition cost found for 1 of 2 lots.')
    expect(view.querySelector('.position-cost')).toBeNull()
    expect(view.querySelector('.position-pnl')).toBeNull()
  })

  it.each(['head', 'lot'])('cancels a lookup when the %s changes and ignores its late result', async changed => {
    const { market, view, click, complete } = mount()
    click()
    const cancel = requestCosts.mock.results[0].value
    market.value = changed === 'head' ? marketAt('cc'.repeat(32)) : marketAt(head, [{ ...lot, vout: 1 }])
    await nextTick()
    expect(cancel).toHaveBeenCalledOnce()
    click()
    await complete([400n])
    expect(view.querySelector('.position-pnl')).toBeNull()
    await complete([500n], 1)
    expect(view.querySelector('.position-pnl')?.textContent?.trim()).toBe('-4 sats')
  })

  it('reconciles the combined mark to proceeds when one withdrawal changes the next lot’s value', () => {
    const { view } = mount(marketAt(head, [lot, { ...lot, vout: 1 }]))
    expect(view.querySelector('.position-adjustment dd')?.textContent).toBe('+4 sats')
    expect(view.textContent).toContain('Estimated withdrawal fees4 sats')
    expect(view.querySelector('.position-net dd')?.textContent).toBe('1,000 sats')
  })

  it('shows no return check when the wallet has no shares', () => {
    const { view } = mount(marketAt(head, []))
    expect(view.querySelector('.casino-position-stats dd')?.textContent).toBe('0 shares')
    expect(view.querySelector('button')).toBeNull()
  })

  it('keeps estimated proceeds unavailable when a lot rounds down to zero', () => {
    const market = marketAt(head, [{ ...lot, shares: 1n, ready: false }])
    const { view } = mount({ ...market, navSats: 100 })
    expect(view.textContent).toContain('Estimated proceedsUnavailable')
    expect(view.textContent).toContain('At least one lot is too small to pay a whole sat after fees.')
    expect(view.textContent).toContain('Renewal needed for 1 shares in 1 lot.')
  })

  it('allows retry and cancels an active check on unmount', async () => {
    const { view, click, complete } = mount()
    click()
    await complete('unavailable')
    expect(view.textContent).toContain('Couldn’t check acquisition costs.')
    click()
    const cancel = requestCosts.mock.results[1].value
    dispose?.()
    dispose = undefined
    expect(cancel).toHaveBeenCalledOnce()
  })
})

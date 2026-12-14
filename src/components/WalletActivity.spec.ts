import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, shallowRef } from 'vue'
import type { Activity, Wallet } from '@arkade-os/sdk'
import type { WalletActivityDetails } from '@/services/walletActivity'
import WalletActivity from './WalletActivity.vue'

const readActivity = vi.hoisted(() => vi.fn<() => Promise<Map<string, WalletActivityDetails>>>())
vi.mock('@/services/walletActivity', () => ({ activityPages: () => readActivity }))

let dispose: (() => void) | undefined
beforeEach(() => {
  vi.useFakeTimers()
  readActivity.mockReset().mockResolvedValue(new Map())
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.useRealTimers()
})

function mountActivity(initialStatus = 'loading') {
  const wallet = shallowRef<Wallet | null>({} as Wallet)
  const status = ref(initialStatus)
  const history = shallowRef<Activity[]>([])
  const retry = vi.fn(() => { status.value = 'loading' })
  const host = document.createElement('div')
  document.body.append(host)
  const app = createApp(() => h(WalletActivity, {
    wallet: wallet.value, status: status.value, history: history.value, network: 'mutinynet', onRetry: retry,
  }))
  app.mount(host)
  const close = () => {
    app.unmount()
    host.remove()
    dispose = undefined
  }
  dispose = close
  return { wallet, status, history, retry, host, close }
}

async function setStatus(view: ReturnType<typeof mountActivity>, status: string) {
  view.status.value = status
  await nextTick()
}

it('distinguishes Direct from the standalone archive in wallet history', async () => {
  const view = mountActivity('ready')
  const poolIds = ['paired', 'direct', 'primary', 'north']
  readActivity.mockResolvedValue(new Map(poolIds.map(poolId => [poolId, {
    poolId, kind: 'wager', label: 'Coinflip wager',
  }])))
  view.history.value = poolIds.map(id => ({ id, amount: -500, txs: [], createdAt: 0, settled: true }))
  await vi.waitFor(() => {
    const names = [...view.host.querySelectorAll('.meta span')].map(row => row.textContent?.split(' · ')[0])
    expect(names).toEqual(['Direct', 'Direct archive', 'Main', 'North'])
  })
})

describe('Wallet Activity history retry', () => {
  it('retries once through the loading and error cycle and resets after a successful read', async () => {
    const view = mountActivity()
    await setStatus(view, 'error')
    await vi.advanceTimersByTimeAsync(599)
    expect(view.retry).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(view.retry).toHaveBeenCalledTimes(1)
    await setStatus(view, 'error')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(view.retry).toHaveBeenCalledTimes(1)

    await setStatus(view, 'ready')
    await setStatus(view, 'loading')
    await setStatus(view, 'error')
    await vi.advanceTimersByTimeAsync(600)
    expect(view.retry).toHaveBeenCalledTimes(2)
  })

  it('cancels the timer on manual refresh without adding another retry if it fails', async () => {
    const view = mountActivity('error')
    await vi.advanceTimersByTimeAsync(250)
    view.host.querySelector<HTMLButtonElement>('.refresh')!.click()
    expect(view.retry).toHaveBeenCalledTimes(1)
    await nextTick()
    await setStatus(view, 'error')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(view.retry).toHaveBeenCalledTimes(1)
  })

  it.each(['loading', 'wallet switch', 'disconnect', 'dismiss', 'cached history'] as const)(
    'cancels the pending retry on %s', async reason => {
      const view = mountActivity('error')
      await vi.advanceTimersByTimeAsync(250)
      if (reason === 'loading') view.status.value = 'loading'
      if (reason === 'wallet switch') view.wallet.value = {} as Wallet
      if (reason === 'disconnect') view.wallet.value = null
      if (reason === 'dismiss') view.close()
      if (reason === 'cached history') view.history.value = [{ id: 'existing', amount: 500, txs: [], createdAt: 0, settled: true }]
      await nextTick()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(view.retry).not.toHaveBeenCalled()
    },
  )
})

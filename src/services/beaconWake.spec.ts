import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IndexerProvider, SubscriptionResponse } from '@arkade-os/sdk'
import { createBeaconWake } from './beaconWake'

function provider() {
  let push: (result: IteratorResult<SubscriptionResponse>) => void
  const unsubscribeForScripts = vi.fn(async () => {})
  const subscribeForScripts = vi.fn<IndexerProvider['subscribeForScripts']>(async () => 'subscription')
  const getSubscription = vi.fn((_id: string, signal: AbortSignal): AsyncIterableIterator<SubscriptionResponse> => ({
    [Symbol.asyncIterator]() { return this },
    next: () => new Promise(resolve => {
      push = resolve
      signal.addEventListener('abort', () => resolve({ done: true, value: undefined }), { once: true })
    }),
  }))
  return {
    subscribeForScripts, getSubscription, unsubscribeForScripts,
    emit: (txid: string) => push({ done: false, value: { txid, scripts: [], newVtxos: [], spentVtxos: [], sweptVtxos: [] } }),
    end: () => push({ done: true, value: undefined }),
  }
}

afterEach(() => vi.useRealTimers())

describe('beacon index wake', () => {
  it('wakes on registration and matching notifications, coalescing while a read is in flight', async () => {
    vi.useFakeTimers()
    const indexer = provider()
    const lifetime = new AbortController()
    const wake = createBeaconWake(indexer, ['order', 'vault', 'vault'], lifetime.signal, event => event.txid === 'target')
    await wake.wait(1_000)
    expect(indexer.subscribeForScripts.mock.calls[0].slice(0, 1)).toEqual([['order', 'vault']])
    expect(wake.subscribed).toBe(true)

    const read = vi.fn()
    void wake.wait(1_000).then(read)
    indexer.emit('unrelated')
    await vi.advanceTimersByTimeAsync(0)
    expect(read).not.toHaveBeenCalled()
    indexer.emit('target')
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledTimes(1)

    indexer.emit('target')
    await vi.advanceTimersByTimeAsync(0)
    indexer.emit('target')
    await vi.advanceTimersByTimeAsync(0)
    await wake.wait(1_000)
    void wake.wait(1_000).then(read)
    await vi.advanceTimersByTimeAsync(999)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(read).toHaveBeenCalledTimes(2)
    wake.close()
    await vi.advanceTimersByTimeAsync(0)
    expect(indexer.unsubscribeForScripts).toHaveBeenCalledExactlyOnceWith('subscription')
  })

  it('falls back to the bounded timer after a broken stream', async () => {
    vi.useFakeTimers()
    const indexer = provider()
    const wake = createBeaconWake(indexer, ['vault'], new AbortController().signal)
    await wake.wait(1_000)
    indexer.end()
    await vi.advanceTimersByTimeAsync(0)
    expect(wake.subscribed).toBe(false)
    const read = vi.fn()
    void wake.wait(350).then(read)
    await vi.advanceTimersByTimeAsync(349)
    expect(read).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(read).toHaveBeenCalledOnce()
    wake.close()
  })

  it('wakes and releases a subscription even if registration finishes after cancellation', async () => {
    const indexer = provider()
    let register!: (id: string) => void
    indexer.subscribeForScripts.mockReturnValueOnce(new Promise(resolve => { register = resolve }))
    const lifetime = new AbortController()
    const wake = createBeaconWake(indexer, ['vault'], lifetime.signal)
    const waiting = wake.wait(1_000)
    lifetime.abort()
    await waiting
    register('late id')
    await Promise.resolve()
    await Promise.resolve()
    expect(indexer.getSubscription).not.toHaveBeenCalled()
    expect(indexer.unsubscribeForScripts).toHaveBeenCalledExactlyOnceWith('late id')
    expect(wake.subscribed).toBe(false)
  })
})

import type { IndexerProvider, SubscriptionResponse } from '@arkade-os/sdk'

type ScriptSubscription = Pick<IndexerProvider, 'subscribeForScripts' | 'getSubscription' | 'unsubscribeForScripts'>

/** Notifications wake fresh index reads. Transaction evidence still comes from those reads. */
export function createBeaconWake(indexer: Partial<ScriptSubscription> | undefined, scripts: string[], signal: AbortSignal,
  matches: (event: SubscriptionResponse) => boolean = () => true) {
  const watched = [...new Set(scripts)]
  const lifetime = new AbortController()
  const waiters = new Set<() => void>()
  let pending = false
  let subscription: string | undefined

  function releaseSubscription() {
    const id = subscription
    subscription = undefined
    if (id) void Promise.resolve().then(() => indexer?.unsubscribeForScripts?.(id)).catch(() => {})
  }

  function wake() {
    if (lifetime.signal.aborted) return
    if (!waiters.size) pending = true
    else for (const resolve of waiters) resolve()
  }

  function close() {
    signal.removeEventListener('abort', close)
    lifetime.abort()
    releaseSubscription()
    for (const resolve of waiters) resolve()
  }

  if (signal.aborted) close()
  else signal.addEventListener('abort', close, { once: true })

  if (!lifetime.signal.aborted && watched.length && indexer?.subscribeForScripts && indexer.getSubscription) {
    const { subscribeForScripts, getSubscription } = indexer
    void (async () => {
      try {
        subscription = await subscribeForScripts.call(indexer, watched, undefined,
          AbortSignal.any([lifetime.signal, AbortSignal.timeout(3_000)]))
        if (lifetime.signal.aborted) return
        // Cover changes during registration. The timer also covers a missed event before the stream opens.
        wake()
        for await (const event of getSubscription.call(indexer, subscription, lifetime.signal)) {
          if (matches(event)) wake()
        }
      } catch {
        // The timer remains available when the subscription endpoint or stream fails.
      } finally {
        releaseSubscription()
      }
    })()
  }

  return {
    get subscribed() { return subscription !== undefined },
    notify: wake,
    wait(delayMs: number): Promise<void> {
      if (lifetime.signal.aborted || pending || delayMs <= 0) {
        pending = false
        return Promise.resolve()
      }
      return new Promise(resolve => {
        function finish() {
          clearTimeout(timer)
          waiters.delete(finish)
          resolve()
        }
        const timer = setTimeout(finish, delayMs)
        waiters.add(finish)
      })
    },
    close,
  }
}

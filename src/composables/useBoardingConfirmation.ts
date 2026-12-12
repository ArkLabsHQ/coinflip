import { watch } from 'vue'

// The incoming-funds stream may only signal the initial mempool arrival.
// Poll only while a visible drawer is waiting for its first confirmation.
export function useBoardingConfirmation(waiting: () => boolean, refresh: () => Promise<unknown>) {
  watch(waiting, (pending, _, cleanup) => {
    if (!pending) return
    let stopped = false
    let delay = 3_000
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      if (!document.hidden) {
        try { await refresh() } catch { /* Leave transient reads to the next check. */ }
        delay = Math.min(delay * 2, 15_000)
      }
      if (!stopped) timer = setTimeout(poll, delay)
    }
    timer = setTimeout(poll, delay)
    cleanup(() => {
      stopped = true
      clearTimeout(timer)
    })
  }, { immediate: true })
}

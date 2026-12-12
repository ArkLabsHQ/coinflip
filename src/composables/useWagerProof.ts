import { onScopeDispose, ref, watch, type Ref } from 'vue'
import type { WagerTimelineData } from '@/services/beaconReceiptLookup'

type ProofState = 'scheduled' | 'checking' | 'verified' | 'unavailable'

/** One verification per visible lookup. Never substitute a later Quicknet round. */
export function useWagerProof(timeline: Ref<WagerTimelineData | undefined>, open: Ref<boolean>) {
  const proof = ref<ProofState>('scheduled')
  const visible = ref(!document.hidden)
  const update = () => { visible.value = !document.hidden }
  document.addEventListener('visibilitychange', update)
  onScopeDispose(() => document.removeEventListener('visibilitychange', update))

  let verified: number | undefined
  watch([timeline, open, visible], ([ticket, expanded, foreground], _, cleanup) => {
    proof.value = 'scheduled'
    if (!ticket || !expanded || !foreground) return
    const { round, drawAt } = ticket
    if (verified === round) {
      proof.value = 'verified'
      return
    }
    let worker: Worker | undefined
    let timer: ReturnType<typeof setTimeout>
    let active = true
    function stop() {
      active = false
      clearTimeout(timer)
      worker?.terminate()
    }
    cleanup(stop)
    function finish(ok: boolean) {
      if (!active) return
      stop()
      if (ok) verified = round
      proof.value = ok ? 'verified' : 'unavailable'
    }
    function check() {
      if (!active) return
      const wait = drawAt * 1000 - Date.now()
      if (wait > 0) {
        timer = setTimeout(check, Math.min(wait, 60_000))
        return
      }
      proof.value = 'checking'
      try {
        worker = new Worker(new URL('../services/wagerProof.worker.ts', import.meta.url), { type: 'module' })
        worker.onmessage = ({ data }) => finish(data?.round === round && data.verified === true)
        worker.onerror = worker.onmessageerror = () => finish(false)
        timer = setTimeout(() => finish(false), 12_000)
        worker.postMessage(round)
      } catch {
        finish(false)
      }
    }
    check()
  }, { immediate: true })
  return proof
}

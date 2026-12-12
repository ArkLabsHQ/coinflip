import { onScopeDispose, ref, watch, type Ref } from 'vue'
import { requestRoundProof } from '@/services/roundProof'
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
    let cancel: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout>
    let active = true
    function stop() {
      active = false
      clearTimeout(timer)
      cancel?.()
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
      cancel = requestRoundProof(round, randomness => finish(!!randomness))
    }
    check()
  }, { immediate: true })
  return proof
}

import { onScopeDispose, ref, watch, type Ref } from 'vue'
import type { QuicknetProofRecord } from '@arkade-os/spellbook/quicknet'
import { requestRoundProof } from '@/services/roundProof'

type ProofState = 'scheduled' | 'checking' | 'verified' | 'unavailable'

/** A proof is bound to the round. A refreshed snapshot or renewed head need not repeat the BLS check. */
export function useWagerProof(timeline: Ref<{ round: number; drawAt: number; drawProof?: QuicknetProofRecord } | undefined>, open: Ref<boolean>, retry = ref(0)) {
  const proof = ref<ProofState>('scheduled')
  const visible = ref(!document.hidden)
  const update = () => { visible.value = !document.hidden }
  document.addEventListener('visibilitychange', update)
  onScopeDispose(() => document.removeEventListener('visibilitychange', update))

  let verified: number | undefined
  const sources = [() => timeline.value?.round, () => timeline.value?.drawAt, open, visible, retry, () => timeline.value?.drawProof?.signature] as const
  watch(sources, ([round, drawAt, expanded, foreground], _, cleanup) => {
    proof.value = 'scheduled'
    if (round === undefined || drawAt === undefined || !expanded || !foreground) return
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
    const check = () => {
      if (!active) return
      const wait = drawAt * 1000 - Date.now()
      if (wait > 0) {
        timer = setTimeout(check, Math.min(wait, 60_000))
        return
      }
      proof.value = 'checking'
      cancel = requestRoundProof(round, randomness => finish(!!randomness), timeline.value?.drawProof)
    }
    check()
  }, { immediate: true })
  return proof
}

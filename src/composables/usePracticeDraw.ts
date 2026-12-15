import { computed, onScopeDispose, shallowRef } from 'vue'
import { futureRound } from '@arkade-os/spellbook/evmnet-clock'
import { sameVariant, winsBeaconBet, type ArcadeVariant } from 'arkade-coinflip/beacon-market'
import { requestRoundProof } from '@/services/roundProof'
import { drandProofUrl } from '@/services/drandChain'

interface Selection {
  variant?: ArcadeVariant
  round: number
  code: number
  gross: number
}
type Draw = Selection & (
  | { state: 'pending' | 'unavailable' }
  | { state: 'verified'; roll: number; payout: number; proofUrl: string }
)

/** No wallet or pool input. One public roll for everyone playing a particular round. */
export function usePracticeDraw() {
  const draw = shallowRef<Draw>()
  const pending = computed(() => draw.value?.state === 'pending')
  const result = computed(() => draw.value?.state === 'verified' ? draw.value : undefined)
  let stop: (() => void) | undefined
  function reset() {
    stop?.()
    stop = undefined
    draw.value = undefined
  }
  onScopeDispose(reset)

  function play(code: number, gross: number, variant?: ArcadeVariant) {
    if (pending.value) return
    const previous = draw.value
    // A retry only rechecks the existing proof, even after more rounds were published.
    const selection = previous?.state === 'unavailable' && previous.code === code && sameVariant(previous.variant, variant)
      ? { round: previous.round, code, gross: previous.gross, variant }
      : { round: futureRound(Math.floor(Date.now() / 1000), 0), code, gross, variant }
    reset()
    const active = { ...selection, state: 'pending' } as const
    draw.value = active
    let finish!: (value?: typeof result.value) => void
    const completed = new Promise<typeof result.value>(resolve => { finish = resolve })
    const cancel = requestRoundProof(selection.round, randomness => {
      if (draw.value !== active) return
      if (!randomness) {
        draw.value = { ...selection, state: 'unavailable' }
        finish()
        return
      }
      // Spellbook recomputes SHA-256(signature) after BLS verification. 64 divides 256.
      const roll = Number.parseInt(randomness.slice(0, 2), 16) % 64
      draw.value = {
        ...selection, state: 'verified', roll,
        payout: winsBeaconBet(code, roll) ? selection.gross : 0,
        proofUrl: drandProofUrl(selection.round, 'evmnet'),
      }
      finish(result.value)
    }, undefined, 'evmnet')
    stop = () => { cancel(); finish() }
    return completed
  }
  return { draw, pending, result, play, reset }
}

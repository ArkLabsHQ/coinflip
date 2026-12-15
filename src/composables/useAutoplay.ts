import { onScopeDispose, ref, shallowRef } from 'vue'
import { autoplayStop, type AutoplayLimits } from '@/services/autoplay'

interface Run {
  limits: AutoplayLimits
  stake: number
  rounds: number
  net: number
  streak: number
}

// Each run owns one in-flight round or one timer. Stop never cancels a
// submitted wager, and a late result cannot restart this or a later run.
export function useAutoplay(play: () => Promise<number | undefined>, blocked: () => string | undefined) {
  const active = shallowRef<Run>()
  const message = ref('')
  let next: ReturnType<typeof setTimeout> | undefined

  function stop(reason = 'Stopped by you.') {
    if (!active.value) return
    clearTimeout(next)
    active.value = undefined
    message.value = reason
  }
  function hidden() {
    if (document.hidden) stop('Tab hidden.')
  }
  const leave = () => stop('Left the table.')
  document.addEventListener('visibilitychange', hidden)
  window.addEventListener('pagehide', leave)
  onScopeDispose(() => {
    leave()
    document.removeEventListener('visibilitychange', hidden)
    window.removeEventListener('pagehide', leave)
  })

  async function advance(run: Run) {
    if (active.value !== run) return
    try {
      const reason = document.hidden ? 'Tab hidden.' : autoplayStop(run.limits, run.stake, run) ?? blocked()
      if (reason) return stop(reason)
      const net = await play()
      if (active.value !== run) return
      if (net === undefined || !Number.isSafeInteger(net) || net < -run.stake) {
        return stop('No verified result. Check the last round.')
      }
      const streak = net > 0 ? Math.max(0, run.streak) + 1 : net < 0 ? Math.min(0, run.streak) - 1 : 0
      const progress = { ...run, net: run.net + net, rounds: run.rounds + 1, streak }
      active.value = progress
      const finished = autoplayStop(run.limits, run.stake, progress)
      if (finished) return stop(finished)
      // Leave the result readable and give the player time to stop.
      next = setTimeout(() => { void advance(progress) }, 1500)
    } catch {
      if (active.value === run) stop('Round interrupted. Check the last round.')
    }
  }

  function start(limits: AutoplayLimits, stake: number) {
    if (active.value) return
    message.value = ''
    const run = { limits: { ...limits }, stake, rounds: 0, net: 0, streak: 0 }
    active.value = run
    void advance(run)
  }
  return { active, start, stop, message }
}

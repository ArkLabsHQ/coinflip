import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { duelPlayer, readDuel, type DuelRoom } from '@/services/coinDuel'

type Phase = 'setup' | 'loading' | 'waiting' | 'invite' | 'drawing' | 'verified' | 'expired' | 'error'

export function useCoinDuel() {
  const router = useRouter()
  const player = duelPlayer()
  const room = shallowRef<DuelRoom | null>(null)
  const role = computed(() => room.value?.host === player ? 'host' : room.value?.guest === player ? 'guest' : 'spectator')
  const phase = ref<Phase>('setup')
  const roll = ref<number>()
  const error = ref('')
  const inviteId = computed(() => router.currentRoute.value.query.duel)
  let request: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let worker: Worker | undefined
  let attemptedSide: 0 | 1 | undefined

  function stop() {
    clearTimeout(timer)
    request?.abort()
    worker?.terminate()
    worker = undefined
  }
  onBeforeUnmount(stop)

  function fail(message: string) {
    phase.value = 'error'
    error.value = message
  }

  function draw(match: DuelRoom) {
    phase.value = 'drawing'
    const failed = () => fail('Could not verify this round. Retry to check the same draw.')
    try {
      const verifier = new Worker(new URL('../services/coinDuel.worker.ts', import.meta.url), { type: 'module' })
      worker = verifier
      const finish = (value: unknown) => {
        if (worker !== verifier) return
        verifier.terminate()
        worker = undefined
        if (value !== 0 && value !== 1) return failed()
        roll.value = value
        phase.value = 'verified'
      }
      verifier.onmessage = event => finish(event.data)
      verifier.onerror = () => finish(null)
    } catch { return failed() }
    worker.postMessage(match)
  }

  function observe(next: DuelRoom) {
    room.value = next
    if (next.guest) return draw(next)
    phase.value = next.host === player ? 'waiting' : 'invite'
    timer = setTimeout(() => { void update('load', next.id) }, document.hidden ? 4000 : 900)
  }

  async function update(action: 'load' | 'join' | 'create', id?: string) {
    stop()
    const controller = new AbortController()
    request = controller
    error.value = ''
    const prior = id && room.value?.id === id ? room.value : undefined
    if (!prior || action !== 'load') {
      phase.value = 'loading'
      roll.value = undefined
      room.value = prior ?? null
    }
    try {
      const path = id ? '/' + id + (action === 'join' ? '/join' : '') : ''
      const response = await fetch('/api/duels' + path, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
        ...(action !== 'load' && {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(action === 'create' ? { player, side: attemptedSide } : { player }),
        }),
      })
      if (controller.signal.aborted) return
      if (response.status === 404) { phase.value = 'expired'; return }
      if (action === 'join' && response.status === 409) return void update('load', id)
      if (response.status === 429) return fail('Please wait a minute before creating another invite.')
      if (!response.ok) throw new Error()
      const next = readDuel(await response.json(), id, prior)
      if (controller.signal.aborted) return
      if (action === 'create') {
        if (next.host !== player || next.side !== attemptedSide || next.guest) throw new Error()
        attemptedSide = undefined
        room.value = next
        // Changing the URL starts the host poll and makes the same room reloadable.
        await router.replace({ query: { ...router.currentRoute.value.query, duel: next.id } })
        return
      }
      if (action === 'join' && next.guest !== player) throw new Error()
      observe(next)
    } catch {
      if (!controller.signal.aborted) fail('Could not reach the duel. Check your connection and retry.')
    }
  }

  const create = (side: 0 | 1) => {
    attemptedSide = side
    return update('create')
  }
  async function join() {
    if (room.value && phase.value === 'invite') await update('join', room.value.id)
  }
  async function retry() {
    if (attemptedSide !== undefined) return create(attemptedSide)
    if (room.value?.round) return draw(room.value)
    if (typeof inviteId.value === 'string') await update('load', inviteId.value)
  }
  watch(inviteId, id => {
    stop()
    attemptedSide = undefined
    if (room.value && room.value.id === id) observe(room.value)
    else if (typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) void update('load', id)
    else { phase.value = 'setup'; room.value = null; roll.value = undefined }
  }, { immediate: true })
  return { room, role, phase, error, roll, create, join, retry }
}

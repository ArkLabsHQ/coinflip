import { computed, ref, shallowRef, watch } from 'vue'
import { playTable, resumeTable, type FlipReceipt } from '@/services/beaconTable'
import type { useBeaconTable } from './useBeaconTable'

type Selection = { code: number; stake: number }
type Ticket = {
  owner: string | null
  started: number
  selection?: Selection
  result?: { receipt?: FlipReceipt; error: string }
}

// Keep following the same wallet action when the player visits another screen.
// The signed order journal remains the source of truth across a reload.
const current = shallowRef<Ticket>()

export function useArcadeTicket(table: ReturnType<typeof useBeaconTable>) {
  const { actionError, owner, pending, perform, progress, storeReceipt, wallet } = table
  const ticket = computed(() => current.value?.owner === owner.value ? current.value : undefined)
  const running = computed(() => !!ticket.value && !ticket.value.result)
  const waiting = ref(false)

  watch(() => running.value ? ticket.value?.started : undefined, (started, _, cleanup) => {
    waiting.value = false
    if (started === undefined) return
    const delay = started + 1500 - performance.now()
    if (delay <= 0) { waiting.value = true; return }
    const timer = setTimeout(() => { waiting.value = true }, delay)
    cleanup(() => clearTimeout(timer))
  }, { immediate: true })

  async function run(selection?: Selection) {
    if (pending.value || !wallet.value || running.value) return
    const active: Ticket = { owner: owner.value, started: performance.now(), selection }
    current.value = active
    const report = (text: string) => { progress.value = text }
    const receipt = await perform(connected => {
      if (!selection) return resumeTable(connected, report)
      const { code, stake } = selection
      return playTable(connected, stake, code === 0 ? 'heads' : code === 1 ? 'tails' : code, report)
    }, selection ? 'Preparing wager…' : 'Recovering wager…')
    if (receipt) storeReceipt(receipt, active.owner)
    if (current.value === active) current.value = { ...active, result: { receipt, error: actionError.value } }
  }

  function dismiss() {
    if (ticket.value?.result) current.value = undefined
  }

  return { ticket, running, waiting, run, dismiss }
}

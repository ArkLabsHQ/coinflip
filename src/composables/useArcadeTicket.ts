import { computed, ref, shallowRef, watch } from 'vue'
import { sameVariant, type ArcadeVariant } from 'arkade-coinflip/beacon-market'
import type { BeaconAdmission, FlipReceipt, FundedWager, VerifiedDraw } from '@/services/beaconTable'
import { walletTable } from '@/store/modules/ark/walletRuntime'
import type { useBeaconTable } from './useBeaconTable'
import { usePlaySession } from './usePlaySession'

type Selection = { code: number; stake: number; variant?: ArcadeVariant }
type Ticket = {
  owner: string | null
  started: number
  selection?: Selection
  funded?: FundedWager
  draw?: VerifiedDraw
  result?: { receipt?: FlipReceipt; error: string }
}

// Keep following the same wallet action when the player visits another screen.
// The signed order journal remains the source of truth across a reload.
const current = shallowRef<Ticket>()

export function useArcadeTicket(table: ReturnType<typeof useBeaconTable>) {
  const { actionError, owner, pending, perform, progress, wallet } = table
  const session = usePlaySession(owner)
  function storeReceipt(receipt: FlipReceipt, player: string | null) {
    table.storeReceipt(receipt, player)
    return player && session.recordLive(player, receipt)
  }
  const ticket = computed(() => current.value?.owner === owner.value ? current.value : undefined)
  const running = computed(() => !!ticket.value && !ticket.value.result)
  const waiting = ref(false)
  const observing = ref(false)
  const admission = shallowRef<BeaconAdmission>()

  watch([wallet, owner, pending], ([connected, player, busy], _, cleanup) => {
    observing.value = false
    admission.value = undefined
    if (!connected || !player || busy) return
    let active = true, reading = false, changed = false, attempts = 0
    let timer: ReturnType<typeof setTimeout>
    const visible = () => active && !document.hidden && connected === wallet.value && player === owner.value && !pending.value
    async function check() {
      if (!connected || !visible() || reading) return
      clearTimeout(timer)
      reading = true
      try {
        const { checkSavedWager } = walletTable(connected)
        const state = await checkSavedWager(connected, ({ orderTxid, receipt }) => {
          if (!visible() || running.value) return false
          if (receipt) storeReceipt(receipt, player)
          admission.value = undefined
          table.clearSavedWager(orderTxid)
          current.value = { owner: player, started: performance.now(), result: { receipt, error: '' } }
          return true
        }, admission.value ? undefined : details => {
          if (visible() && !running.value) admission.value = details
        })
        if (!active) return
        observing.value = state === 'pending'
        if (state === 'done') void table.refresh()
        if (state !== 'pending') return
      } catch { /* Leave the journal available for manual recovery and retry the index later. */ }
      finally {
        reading = false
        if (changed && visible()) {
          changed = false
          queueMicrotask(check)
        }
      }
      if (visible()) timer = setTimeout(check, ++attempts < 5 ? 1500 : 6000)
    }
    const onChanged = (event: StorageEvent) => {
      if (!event.key?.startsWith('coinflip:beacon-order:v1:') || event.key.includes(':vault')) return
      admission.value = undefined
      if (reading) changed = true
      else void check()
    }
    document.addEventListener('visibilitychange', check)
    window.addEventListener('storage', onChanged)
    cleanup(() => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('storage', onChanged)
    })
    void check()
  }, { immediate: true })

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
    const savedOrder = table.status.value?.pending
    if (!selection && !savedOrder) return
    const connectedWallet = wallet.value
    let active: Ticket = { owner: owner.value, started: performance.now(), selection }
    current.value = active
    const report = (text: string, draw?: VerifiedDraw, funded?: FundedWager) => {
      if (current.value !== active || owner.value !== active.owner || wallet.value !== connectedWallet) return
      progress.value = text
      if (funded && !active.funded && (selection || savedOrder === funded.orderTxid)) {
        active = { ...active, funded }
        current.value = active
      }
      const matches = draw && (!active.funded || active.funded.orderTxid === draw.orderTxid) && (selection
        ? draw.code === selection.code && draw.stakeSats === selection.stake && sameVariant(draw.variant, selection.variant)
        : draw.orderTxid === savedOrder)
      if (matches && !active.draw) {
        active = { ...active, draw }
        current.value = active
      }
    }
    const receipt = await perform((connected, { playTable, resumeTable }) => {
      if (!selection) return resumeTable(connected, report, savedOrder!)
      const { code, stake } = selection
      const pick = selection.variant ?? (code === 0 ? 'heads' : code === 1 ? 'tails' : code)
      return playTable(connected, stake, pick, report)
    }, selection ? 'Preparing wager…' : 'Recovering wager…')
    const settled = receipt && storeReceipt(receipt, active.owner)
    if (current.value === active) current.value = { ...active, draw: undefined, result: { receipt, error: actionError.value } }
    return settled ? receipt : undefined
  }

  function dismiss() {
    if (ticket.value?.result) current.value = undefined
  }

  return { ticket, running, waiting, observing, admission, run, dismiss, session }
}

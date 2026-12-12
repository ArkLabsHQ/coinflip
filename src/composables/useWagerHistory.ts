import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import type { WagerHistoryEntry } from '@/services/beaconTable'
import { walletTable } from '@/store/modules/ark/walletRuntime'
import type { useBeaconTable } from './useBeaconTable'

export function useWagerHistory({ wallet, owner, pending, lastReceipt }: ReturnType<typeof useBeaconTable>) {
  const personal = ref(false)
  const entries = shallowRef<WagerHistoryEntry[]>([])
  const busy = ref(false)
  const failed = ref(false)
  const more = ref(false)
  const visible = ref(3)
  const revision = ref(0)
  let storageKey = ''
  const refunds = computed(() => entries.value.filter(item => item.result === 'refunded'))
  const verified = computed(() => entries.value.flatMap(({ result }) => result && result !== 'refunded' ? [result] : []))
  const retry = () => { revision.value++ }
  const changed = (event: StorageEvent) => {
    if (event.key === storageKey && personal.value) retry()
  }
  window.addEventListener('storage', changed)
  onScopeDispose(() => window.removeEventListener('storage', changed))
  watch([wallet, owner], () => {
    personal.value = false
    entries.value = []
    storageKey = ''
  }, { flush: 'sync' })
  watch(pending, active => { if (!active && personal.value) retry() })
  watch([personal, visible, revision, lastReceipt], async ([show, limit], _, cleanup) => {
    const connected = wallet.value
    if (!show || !connected) {
      visible.value = 3
      entries.value = []
      busy.value = false
      return
    }
    let current = true
    cleanup(() => { current = false })
    const valid = () => current && personal.value && wallet.value === connected
    busy.value = true
    failed.value = false
    more.value = false
    try {
      const { readWagerPage, savedWagerIds } = walletTable(connected)
      const { ids, storageKey: key } = await savedWagerIds(connected)
      if (!valid()) return
      storageKey = key
      const page = ids.slice(0, limit)
      more.value = ids.length > page.length
      const checked = new Map(entries.value.filter(item => item.result).map(item => [item.orderTxid, item]))
      const missing = page.filter(id => !checked.has(id))
      const publish = () => { entries.value = page.flatMap(id => checked.get(id) ?? []) }
      publish()
      while (missing.length) {
        const rows = await readWagerPage(connected, missing.splice(0, 3))
        if (!valid()) return
        rows.forEach(row => checked.set(row.orderTxid, row))
        publish()
      }
      failed.value = entries.value.some(item => !item.result)
    } catch {
      if (valid()) failed.value = true
    } finally {
      if (valid()) busy.value = false
    }
  })
  return { personal, verified, refunds, busy, failed, more, retry, showMore: () => { visible.value += 3 } }
}

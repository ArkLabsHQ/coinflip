import { onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import type { FlipReceipt, TableStatus } from '@/services/beaconTable'
import type { ReceiptCheck, CheckedPlays } from '@/services/recentPlays.worker'

export function useRecentPlays(status: Ref<TableStatus | undefined>) {
  const plays = shallowRef<FlipReceipt[]>([])
  const phase = ref<'ready' | 'checking' | 'unavailable'>('ready')
  let worker: Worker | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0
  let previous = ''
  let vault: string | undefined

  function stop() {
    clearTimeout(timer)
    worker?.terminate()
    worker = undefined
  }
  onScopeDispose(stop)

  function unavailable() {
    stop()
    previous = ''
    phase.value = 'unavailable'
  }

  watch(status, table => {
    const rows = table?.recent ?? []
    const drand = table?.receiptVault?.beacon?.drand
    const snapshot = JSON.stringify([table?.shareAssetId, table?.edgeBps, drand, rows])
    if (snapshot === previous) return
    previous = snapshot
    revision++
    clearTimeout(timer)
    if (!table || !rows.length) {
      stop()
      plays.value = []
      phase.value = 'ready'
      return
    }

    // An order ID by itself cannot identify a checked proof or its quoted payout.
    const accepted = new Map<string, FlipReceipt>()
    if (vault === table.shareAssetId) {
      for (const row of plays.value) {
        if (row.edgeBps === table.edgeBps && row.drand === drand) accepted.set(JSON.stringify(row), row)
      }
    }
    vault = table.shareAssetId
    const keys = new Map(rows.map(row => [JSON.stringify(row), row]))
    const publish = () => {
      plays.value = Array.from(keys.keys(), key => accepted.get(key)).filter(row => row !== undefined)
    }
    publish()
    const unchecked = Array.from(keys).filter(([key]) => !accepted.has(key)).map(([, row]) => row)
    if (!unchecked.length) {
      phase.value = 'ready'
      return
    }
    phase.value = 'checking'
    try {
      worker ??= new Worker(new URL('../services/recentPlays.worker.ts', import.meta.url), { type: 'module' })
      const active = worker
      active.onmessage = ({ data }: MessageEvent<CheckedPlays>) => {
        if (worker !== active || data.revision !== revision) return
        for (const row of data.accepted) accepted.set(JSON.stringify(row), row)
        publish()
        if (data.done) {
          clearTimeout(timer)
          phase.value = 'ready'
        }
      }
      active.onerror = active.onmessageerror = () => { if (worker === active) unavailable() }
      timer = setTimeout(unavailable, 30_000)
      active.postMessage({ revision, edgeBps: table.edgeBps, rows: unchecked, ...(drand && { drand }) } satisfies ReceiptCheck)
    } catch { unavailable() }
  }, { immediate: true })
  return { plays, phase }
}

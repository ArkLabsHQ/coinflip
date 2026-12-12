import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, shallowRef } from 'vue'
import type { FlipReceipt, TableStatus } from '@/services/beaconTable'
import type { CheckedPlays, ReceiptCheck } from '@/services/recentPlays.worker'
import { useRecentPlays } from './useRecentPlays'

const row = { orderTxid: 'aa'.repeat(32), edgeBps: 100, payoutSats: 0 } as FlipReceipt
const later = { ...row, orderTxid: 'bb'.repeat(32) }
const view = (recent: FlipReceipt[], edgeBps = 100, shareAssetId = 'a') => ({ recent, edgeBps, shareAssetId }) as TableStatus

function setup() {
  const calls: ReceiptCheck[] = []
  const workers: StubWorker[] = []
  class StubWorker {
    onmessage!: (event: { data: CheckedPlays }) => void
    onerror!: () => void
    terminate = vi.fn()
    constructor() { workers.push(this) }
    postMessage(data: ReceiptCheck) { calls.push(structuredClone(data)) }
    deliver(batch: number, accepted: FlipReceipt[], done = true) {
      this.onmessage({ data: { revision: calls[batch].revision, accepted: structuredClone(accepted), done } })
    }
  }
  vi.stubGlobal('Worker', StubWorker)
  const status = shallowRef<TableStatus>()
  const scope = effectScope()
  const feed = scope.run(() => useRecentPlays(status))!
  const load = async (value?: TableStatus) => { status.value = value; await nextTick() }
  return { ...feed, calls, workers, load, scope }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('recent draw verification', () => {
  it('publishes in table order, reuses only exact verified rows and drops an edited receipt immediately', async () => {
    const { plays, phase, workers, calls, load, scope } = setup()
    await load(view([row, row, later]))
    expect(plays.value).toEqual([])
    expect(calls[0].rows).toEqual([row, later])
    workers[0].deliver(0, [row], false)
    expect(plays.value).toEqual([row])
    expect(phase.value).toBe('checking')
    await load(view([{ ...row }, { ...row }, { ...later }]))
    expect(calls).toHaveLength(1)
    workers[0].deliver(0, [later])
    expect(phase.value).toBe('ready')
    expect(plays.value).toEqual([row, later])
    const edited = { ...row, payoutSats: 100 }
    await load(view([later, edited]))
    expect(calls[1].rows).toEqual([edited])
    expect(plays.value).toEqual([later])
    workers[0].deliver(1, [])
    expect(plays.value).toEqual([later])
    scope.stop()
    expect(workers[0].terminate).toHaveBeenCalledOnce()
  })

  it('ignores a previous vault or delayed reply after the quote changes or the table closes', async () => {
    const { plays, phase, workers, calls, load, scope } = setup()
    await load(view([row]))
    await load(view([row], 101))
    workers[0].deliver(0, [row])
    expect(plays.value).toEqual([])
    workers[0].deliver(1, [])
    expect(phase.value).toBe('ready')
    await load(view([row]))
    workers[0].deliver(2, [row])
    await load(view([row], 100, 'new'))
    expect(plays.value).toEqual([])
    expect(calls).toHaveLength(4)
    await load()
    workers[0].deliver(3, [row])
    expect(plays.value).toEqual([])
    expect(phase.value).toBe('ready')
    scope.stop()
  })

  it('fails closed on a stalled or failed worker and retries the same snapshot on refresh', async () => {
    vi.useFakeTimers()
    const { plays, phase, workers, load, scope } = setup()
    await load(view([row]))
    vi.advanceTimersByTime(30_000)
    expect(phase.value).toBe('unavailable')
    expect(workers[0].terminate).toHaveBeenCalledOnce()
    await load(view([row]))
    workers[0].deliver(0, [row])
    workers[1].onerror()
    expect(plays.value).toEqual([])
    expect(phase.value).toBe('unavailable')
    await load(view([row]))
    workers[2].deliver(2, [row])
    expect(plays.value).toEqual([row])
    expect(phase.value).toBe('ready')
    scope.stop()
  })
})

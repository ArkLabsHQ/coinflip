import { effectScope, nextTick, ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useWagerProof } from './useWagerProof'

const ticket = { round: 34757129, drawAt: 1797074751, headTxid: 'cc'.repeat(32), orderedAt: null, admittedAt: null }
let dispose: () => void

function setup() {
  const workers: ProofWorker[] = []
  class ProofWorker {
    onmessage?: (message: { data: { round: number; verified: boolean; randomness?: string } }) => void
    postMessage = vi.fn()
    terminate = vi.fn()
    constructor() { workers.push(this) }
  }
  vi.stubGlobal('Worker', ProofWorker)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const scope = effectScope()
  dispose = () => scope.stop()
  const current = ref(ticket)
  const expanded = ref(true)
  const proof = scope.run(() => useWagerProof(current, expanded))!
  return { proof, current, workers, expanded, hidden }
}

afterEach(() => {
  dispose?.()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('pending proof lookup', () => {
  it('clears a verified result if the refreshed chain is malformed', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(ticket.drawAt * 1000 + 5000)
    const { proof, current, workers } = setup()
    const round = ticket.round + 100
    current.value = { ...ticket, round }
    await nextTick()
    workers.at(-1)!.onmessage?.({ data: { round, verified: true, randomness: 'ab'.repeat(32) } })
    expect(proof.value).toBe('verified')
    current.value = Object.assign({ ...ticket, round }, { drand: null })
    await nextTick()
    expect(proof.value).toBe('unavailable')
  })

  it('only sends the public round, waits for its schedule and rejects a different round', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(ticket.drawAt * 1000 - 20)
    const { proof, workers } = setup()
    expect(proof.value).toBe('scheduled')
    expect(workers).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(proof.value).toBe('checking')
    expect(workers[0].postMessage).toHaveBeenCalledExactlyOnceWith(ticket.round)
    workers[0].onmessage?.({ data: { round: ticket.round + 1, verified: true, randomness: 'aa'.repeat(32) } })
    expect(proof.value).toBe('unavailable')
    expect(workers[0].terminate).toHaveBeenCalledOnce()
  })

  it('cancels stale work when the ticket changes, the tab hides or the panel closes', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(ticket.drawAt * 1000 + 5000)
    const { proof, current, workers, expanded, hidden } = setup()
    current.value = { ...ticket, round: ticket.round + 1, drawAt: ticket.drawAt + 3 }
    await nextTick()
    expect(workers[0].terminate).toHaveBeenCalled()
    workers[0].onmessage?.({ data: { round: ticket.round, verified: true } })
    expect(proof.value).toBe('checking')
    hidden.mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
    expect(workers[1].terminate).toHaveBeenCalled()
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
    expanded.value = false
    await nextTick()
    expect(workers[2].terminate).toHaveBeenCalled()
    expanded.value = true
    await nextTick()
    workers[3].onmessage?.({ data: { round: current.value.round, verified: true, randomness: 'aa'.repeat(32) } })
    expect(proof.value).toBe('verified')
    await vi.advanceTimersByTimeAsync(12000)
    expect(proof.value).toBe('verified')
  })

  it('bounds a stalled worker and allows the same round to be checked again', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(ticket.drawAt * 1000)
    const { proof, workers, expanded } = setup()
    await vi.advanceTimersByTimeAsync(12000)
    expect(proof.value).toBe('unavailable')
    expect(workers[0].terminate).toHaveBeenCalled()
    expanded.value = false
    await nextTick()
    expanded.value = true
    await nextTick()
    expect(workers[1].postMessage).toHaveBeenCalledWith(ticket.round)
    dispose()
    expect(workers[1].terminate).toHaveBeenCalled()
  })
})

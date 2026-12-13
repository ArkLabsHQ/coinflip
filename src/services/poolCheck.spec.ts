import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import type { AdmissionRecovery, PendingTicket, PoolCheckRequest, PoolEvidence, RetiredPoolActivity } from './poolCheck'

const head = 'a'.repeat(64)
const evidence = {
  descriptor: { network: 'regtest', bootstrapTxid: head },
  snapshot: { outpoint: { txid: head, vout: 0 } },
} as PoolEvidence
const activity = { head } as Extract<PoolCheckRequest, { activity: unknown }>['activity']
const ticket = { timeline: { headTxid: head } } as PendingTicket
const retirement: RetiredPoolActivity = {
  lastIdleTxid: head, burnTxid: 'b'.repeat(64), sharesBurned: '1000000', finalWithdrawalSats: '950',
  initialSats: '1000', initialSupply: '1000000', depositsSats: '100', withdrawalsSats: '1050', feesSats: '3',
  stakedSats: '500', paidSats: '550', gamePnlSats: '-50', lockedStakeSats: '0', equitySats: '0', supply: '0',
}

class CheckWorker {
  static instances: CheckWorker[] = []
  onmessage?: (message: { data: unknown }) => void
  onerror?: () => void
  onmessageerror?: () => void
  postMessage = vi.fn<(message: { id: number; request: PoolCheckRequest }) => void>()
  terminate = vi.fn()

  constructor() {
    CheckWorker.instances.push(this)
  }

  get latest() {
    return this.postMessage.mock.lastCall![0]
  }

  reply(result: unknown, id = this.latest.id) {
    this.onmessage?.({ data: { id, result } })
  }
}

let checks: typeof import('./poolCheck')
beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.stubGlobal('Worker', CheckWorker)
  CheckWorker.instances = []
  checks = await import('./poolCheck')
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('pool verification worker', () => {
  it('reuses the worker across ticket and pool checks and ignores a stale reply', () => {
    const admission = vi.fn(), pool = vi.fn(), again = vi.fn()
    checks.requestTicketCheck(evidence, ticket, admission)
    const [worker] = CheckWorker.instances
    const first = worker.latest.id
    expect(worker.latest.request).toMatchObject({ ticket })
    worker.reply('verified')
    expect(admission).toHaveBeenCalledExactlyOnceWith('verified')

    checks.requestPoolCheck(structuredClone(evidence), activity, pool)
    expect(CheckWorker.instances).toHaveLength(1)
    expect(worker.latest.id).not.toBe(first)
    expect(worker.latest.request).toMatchObject({ activity })
    worker.reply('verified', first)
    expect(pool).not.toHaveBeenCalled()
    worker.reply('verified')
    expect(pool).toHaveBeenCalledExactlyOnceWith('verified')

    checks.requestPoolCheck(evidence, activity, again)
    expect(CheckWorker.instances).toHaveLength(1)
    worker.reply('mismatch')
    expect(again).toHaveBeenCalledExactlyOnceWith('mismatch')
  })

  it('expires the idle worker and uses a different worker for a different vault', () => {
    checks.requestPoolCheck(evidence, activity, vi.fn())
    const [first] = CheckWorker.instances
    first.reply('verified')
    const other = { ...evidence, descriptor: { ...evidence.descriptor, bootstrapTxid: 'b'.repeat(64) } }
    checks.requestPoolCheck(other, activity, vi.fn())
    expect(CheckWorker.instances).toHaveLength(2)
    const otherWorker = CheckWorker.instances[1]
    otherWorker.reply('verified')
    vi.advanceTimersByTime(60_000)
    expect(otherWorker.terminate).toHaveBeenCalledTimes(1)
    checks.requestPoolCheck(other, activity, vi.fn())
    expect(CheckWorker.instances).toHaveLength(3)
  })

  it('isolates overlapping calls and ignores a cancelled response', () => {
    const blocked = vi.fn(), live = vi.fn()
    const cancel = checks.requestPoolCheck(evidence, activity, blocked)
    const [first] = CheckWorker.instances
    const late = first.onmessage
    checks.requestTicketCheck(evidence, ticket, live)
    expect(CheckWorker.instances).toHaveLength(2)
    const second = CheckWorker.instances[1]
    cancel()
    expect(first.terminate).toHaveBeenCalledTimes(1)
    late?.({ data: { id: first.latest.id, result: 'verified' } })
    expect(blocked).not.toHaveBeenCalled()
    expect(live).not.toHaveBeenCalled()
    second.reply('verified')
    expect(live).toHaveBeenCalledExactlyOnceWith('verified')
  })

  it.each(['timeout', 'error', 'messageerror'] as const)('discards the worker after %s', failure => {
    const done = vi.fn()
    checks.requestPoolCheck(evidence, activity, done)
    const [first] = CheckWorker.instances
    if (failure === 'timeout') vi.advanceTimersByTime(30_000)
    else first[failure === 'error' ? 'onerror' : 'onmessageerror']?.()
    expect(done).toHaveBeenCalledExactlyOnceWith('unavailable')
    expect(first.terminate).toHaveBeenCalledTimes(1)
    checks.requestPoolCheck(evidence, activity, vi.fn())
    expect(CheckWorker.instances).toHaveLength(2)
  })

  it('preserves bigint lots while stripping Vue proxies before sending', () => {
    const lots = reactive([{ txid: head, vout: 1, shares: 12n }])
    const done = vi.fn()
    checks.requestPositionCosts(reactive(evidence), lots, done)
    const [worker] = CheckWorker.instances
    expect(() => structuredClone(worker.latest)).not.toThrow()
    expect(worker.latest.request).toEqual({ ...evidence, lots })
    worker.reply([3n])
    expect(done).toHaveBeenCalledExactlyOnceWith([3n])
  })

  it('sends the admission recovery proof through the existing verified worker', () => {
    const admissionRecovery: AdmissionRecovery = { outpoint: head + ':0', rejectedAt: 1000, fundedAt: 2000, resumedAt: 3000 }
    const done = vi.fn()
    checks.requestPoolCheck(evidence, activity, vi.fn())
    const [worker] = CheckWorker.instances
    worker.reply('verified')
    checks.requestAdmissionRecoveryCheck(reactive(evidence), reactive(admissionRecovery), done)
    expect(CheckWorker.instances).toHaveLength(1)
    expect(worker.latest.request).toEqual({ ...evidence, admissionRecovery })
    worker.reply('verified')
    expect(done).toHaveBeenCalledExactlyOnceWith('verified')
  })

  it('accepts verified indexed aliases only for the matching rejection request', () => {
    const rejectedBatch = { txid: 'c'.repeat(64), round: 45 }
    const alias = 'b'.repeat(64)
    const done = vi.fn()
    checks.requestBatchRecoveryCheck(evidence, rejectedBatch, done)
    const [worker] = CheckWorker.instances
    expect(worker.latest.request).toEqual({ ...evidence, rejectedBatch })
    const result = { verifiedBatchTxids: [alias, rejectedBatch.txid] }
    worker.reply(result, worker.latest.id + 1)
    expect(done).not.toHaveBeenCalled()
    worker.reply(result)
    expect(done).toHaveBeenCalledExactlyOnceWith('verified', result.verifiedBatchTxids)
  })

  it.each([
    ['b'.repeat(64)],
    ['c'.repeat(64), 'bad'],
    ['c'.repeat(64), 'b'.repeat(64) + '\n'],
    ['c'.repeat(64), 'c'.repeat(64)],
  ])('rejects invalid or incomplete worker aliases %#', (...verifiedBatchTxids) => {
    const done = vi.fn()
    checks.requestBatchRecoveryCheck(evidence, { txid: 'c'.repeat(64), round: 45 }, done)
    CheckWorker.instances[0].reply({ verifiedBatchTxids })
    expect(done).toHaveBeenCalledExactlyOnceWith('unavailable')
  })

  it('requires explicit indexed aliases for retirement without a current snapshot', () => {
    const retiredBatch = { txid: 'c'.repeat(64), round: 45 }
    const done = vi.fn()
    checks.requestRetiredBatchRecoveryCheck(reactive(evidence.descriptor), retiredBatch, done)
    const [first] = CheckWorker.instances
    expect(first.latest.request).toEqual({ descriptor: evidence.descriptor, retiredBatch })
    first.reply('verified')
    expect(done).toHaveBeenCalledExactlyOnceWith('unavailable')
    expect(first.terminate).toHaveBeenCalledTimes(1)

    done.mockClear()
    checks.requestRetiredBatchRecoveryCheck(evidence.descriptor, retiredBatch, done)
    const result = { verifiedBatchTxids: [head, retiredBatch.txid] }
    CheckWorker.instances[1].reply(result)
    expect(done).toHaveBeenCalledExactlyOnceWith('verified', result.verifiedBatchTxids)
  })

  it('uses the verified final withdrawal only for the matching worker request', () => {
    const done = vi.fn()
    checks.requestRetiredPoolCheck(reactive(evidence.descriptor), done)
    const [worker] = CheckWorker.instances
    expect(worker.latest.request).toEqual({ descriptor: evidence.descriptor, retirement: true })
    worker.reply({ retirement }, worker.latest.id + 1)
    expect(done).not.toHaveBeenCalled()
    worker.reply({ retirement })
    expect(done).toHaveBeenCalledExactlyOnceWith(retirement)
  })

  it.each([
    'verified', 'mismatch', 'unavailable', { retirement: {} },
    { retirement: { ...retirement, burnTxid: head } },
    { retirement: { ...retirement, equitySats: '100' } },
    { retirement: { ...retirement, supply: '1' } },
    { retirement: { ...retirement, lockedStakeSats: '1' } },
    { retirement: { ...retirement, withdrawalsSats: '950' } },
    { retirement: { ...retirement, paidSats: '549' } },
    { retirement: { ...retirement, finalWithdrawalSats: '1051' } },
  ])('does not report retirement without valid indexed evidence %#', result => {
    const done = vi.fn()
    checks.requestRetiredPoolCheck(evidence.descriptor, done)
    const [worker] = CheckWorker.instances
    worker.reply(result)
    expect(done).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  it('ignores a final withdrawal result after the caller cancelled', () => {
    const done = vi.fn()
    const cancel = checks.requestRetiredPoolCheck(evidence.descriptor, done)
    const [worker] = CheckWorker.instances
    const reply = worker.onmessage
    cancel()
    reply?.({ data: { id: worker.latest.id, result: { retirement } } })
    expect(worker.terminate).toHaveBeenCalledTimes(1)
    expect(done).not.toHaveBeenCalled()
  })

  it('sends the observed rejection cutoff to the existing index worker', () => {
    const done = vi.fn()
    checks.requestCheckedAdmissionCheck(reactive(evidence), 1000, done)
    const [worker] = CheckWorker.instances
    expect(worker.latest.request).toEqual({ ...evidence, checkedAdmissionAfter: 1000 })
    worker.reply('unavailable')
    expect(done).toHaveBeenCalledExactlyOnceWith('unavailable')
  })
})

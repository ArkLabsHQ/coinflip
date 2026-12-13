import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, effectScope, shallowRef } from 'vue'
import { projectTable, unavailable, type TableStatus } from './beaconMarket'
import { observePoolOperator, operatorRefused, usePoolReview } from './otherPools'
import { requestBatchRecoveryCheck, type PoolCheckResult } from './poolCheck'

vi.mock('./poolCheck', () => ({ requestBatchRecoveryCheck: vi.fn() }))
const check = vi.mocked(requestBatchRecoveryCheck)
const round = 34_757_129
const failed = 'a'.repeat(64)
const renewed = 'b'.repeat(64)
const successor = 'c'.repeat(64)

function table(id: string, txid = successor, fundedRound?: number): TableStatus {
  const receiptVault = {
    version: 1, name: id, network: 'regtest', operatorUrl: 'http://localhost:7070',
    controlAssetId: id + '-control', shareAssetId: id + '-shares',
    operatorPubkey: 'operator', operatorPayoutPkScript: 'script', operatorFeeBps: 0,
    minHouseEdgeBps: 100, maxStakeBps: 2000, bootstrapTxid: 'bootstrap', checkpointPsbts: ['', ''],
    beacon: { games: 2, admissionProof: 1, depositFeeBps: 50, withdrawalFeeBps: 75 },
  } satisfies NonNullable<TableStatus['receiptVault']>
  const snapshot = {
    outpoint: { txid, vout: 0 }, phase: fundedRound ? 'funded' : 'idle',
    batch: fundedRound ? { round: fundedRound, ticketsHex: '' } : undefined,
    valueSats: '100330', navSats: '100000', supply: '100000', readyForOperations: true,
    expiresAt: null, expiresAtHeight: null, admissionClosesAt: null, rescueOpensAt: null,
    requiredLifetimeSeconds: 100, recoveryMarginSeconds: 50,
  } satisfies NonNullable<TableStatus['poolEvidence']>['snapshot']
  return {
    ...unavailable, receiptVault, poolEvidence: { descriptor: receiptVault, snapshot }, available: !fundedRound,
    busy: !!fundedRound, navSats: 100000, maxStakeBps: 2000, maxStakeSats: 20000,
    edgeBps: 100, shareAssetId: receiptVault.shareAssetId,
    draw: fundedRound ? { round: fundedRound, delayed: true, issue: 'unsupported-proof' } : undefined,
  }
}

let attempts: { done: (result: PoolCheckResult) => void; cancel: ReturnType<typeof vi.fn> }[]
beforeEach(() => {
  vi.useFakeTimers()
  attempts = []
  check.mockReset().mockImplementation((_evidence, _batch, done) => {
    const cancel = vi.fn()
    attempts.push({ done, cancel })
    return cancel
  })
})
afterEach(() => vi.useRealTimers())

describe('shared operator recovery', () => {
  it('updates recommendations only after the indexed proof for the rejected batch', () => {
    const pools = { east: table('east') }
    const refused = table('main', failed, round)
    const idle = { ...table('main'), admissionPause: 'recovery-only' as const }
    const scope = effectScope()
    try {
      const current = shallowRef<TableStatus | undefined>(refused)
      const choice = scope.run(() => {
        const review = usePoolReview(pools, current)
        return computed(() => review()?.id)
      })!
      expect(choice.value).toBeUndefined()
      current.value = unavailable
      expect(choice.value).toBeUndefined()
      expect(check).not.toHaveBeenCalled()
      current.value = idle
      expect(check).toHaveBeenCalledExactlyOnceWith(idle.poolEvidence, { txid: failed, round }, expect.any(Function))
      expect(choice.value).toBeUndefined()
      attempts[0].done('verified')
      expect(choice.value).toBe('east')
      current.value = refused
      expect(choice.value).toBe('east')
    } finally { scope.stop() }
  })

  it('requires each rejected vault on the same operator to recover separately', () => {
    const pools = { west: table('west') }
    const sibling = pools.west
    observePoolOperator(pools, table('main', failed, round))
    observePoolOperator(pools, table('east', renewed, round))
    observePoolOperator(pools, table('main'))
    attempts[0].done('verified')
    expect(operatorRefused(pools, sibling)).toBe(true)
    observePoolOperator(pools, table('east'))
    expect(check.mock.calls[1][1]).toEqual({ txid: renewed, round })
    attempts[1].done('verified')
    expect(operatorRefused(pools, sibling)).toBe(false)
  })

  it('binds a durable rejection without a snapshot and waits for its removal before checking', () => {
    const pools = { east: table('east') }
    const { descriptor, snapshot } = table('main').poolEvidence!
    const base = { descriptor, snapshot: null, recent: [] }
    const rejectedBatch = { txid: failed, round }
    const durable = projectTable({ ...base, rejectedBatch })
    expect(durable.rejectedBatch).toEqual(rejectedBatch)
    observePoolOperator(pools, durable)
    observePoolOperator(pools, projectTable({ ...base, snapshot, rejectedBatch }))
    expect(check).not.toHaveBeenCalled()
    expect(operatorRefused(pools, pools.east)).toBe(true)
    const idle = projectTable({ ...base, snapshot, admissionPause: 'recovery-only' })
    observePoolOperator(pools, idle)
    expect(check).toHaveBeenCalledExactlyOnceWith(idle.poolEvidence, rejectedBatch, expect.any(Function))
    attempts[0].done('verified')
    expect(operatorRefused(pools, pools.east)).toBe(false)
  })

  it.each([{ txid: 'bad', round }, { txid: failed, round: 0 }, { txid: failed, round: 0x100000000 }])(
    'ignores malformed rejection targets %o',
    rejectedBatch => {
      const { descriptor, snapshot } = table('main').poolEvidence!
      expect(projectTable({ descriptor, snapshot, recent: [], rejectedBatch }).rejectedBatch).toBeUndefined()
    },
  )

  it('leaves unbound holds and still-funded or renewed batches blocked without a worker read', () => {
    const pools = { east: table('east') }
    const sibling = pools.east
    observePoolOperator(pools, { ...table('main'), admissionPause: 'unsupported-proof' })
    observePoolOperator(pools, table('main'))
    expect(operatorRefused(pools, sibling)).toBe(true)
    observePoolOperator(pools, table('main', failed, round))
    observePoolOperator(pools, table('main', renewed, round))
    observePoolOperator(pools, { ...table('main', renewed, round), draw: undefined })
    observePoolOperator(pools, table('main', failed))
    expect(operatorRefused(pools, sibling)).toBe(true)
    expect(check).not.toHaveBeenCalled()
    observePoolOperator(pools, table('main'))
    expect(check.mock.calls[0][1]).toEqual({ txid: failed, round })
  })

  it('deduplicates idle checks and throttles retries until the index has evidence', () => {
    const pools = { east: table('east') }
    const idle = table('main')
    observePoolOperator(pools, table('main', failed, round))
    observePoolOperator(pools, idle)
    observePoolOperator(pools, idle)
    expect(check).toHaveBeenCalledTimes(1)
    attempts[0].done('unavailable')
    vi.advanceTimersByTime(29_999)
    observePoolOperator(pools, idle)
    expect(check).toHaveBeenCalledTimes(1)
    expect(operatorRefused(pools, pools.east)).toBe(true)
    vi.advanceTimersByTime(1)
    observePoolOperator(pools, idle)
    attempts[1].done('verified')
    expect(operatorRefused(pools, pools.east)).toBe(false)
  })

  it('cancels a stale check when a new batch is rejected and ignores a late reply', () => {
    const pools = { east: table('east') }
    const idle = table('main')
    observePoolOperator(pools, table('main', failed, round))
    observePoolOperator(pools, idle)
    observePoolOperator(pools, table('main', renewed, round + 1))
    expect(attempts[0].cancel).toHaveBeenCalledTimes(1)
    attempts[0].done('verified')
    expect(operatorRefused(pools, pools.east)).toBe(true)
    observePoolOperator(pools, idle)
    expect(check.mock.calls[1][1]).toEqual({ txid: renewed, round: round + 1 })
    attempts[1].done('verified')
    expect(operatorRefused(pools, pools.east)).toBe(false)
  })

  it('does not use a previous batch to clear a separate idle admission rejection', () => {
    const pools = { east: table('east') }
    const idle = table('main')
    observePoolOperator(pools, table('main', failed, round))
    observePoolOperator(pools, idle)
    observePoolOperator(pools, { ...idle, admissionPause: 'unsupported-proof' })
    expect(attempts[0].cancel).toHaveBeenCalledTimes(1)
    attempts[0].done('verified')
    observePoolOperator(pools, idle)
    expect(check).toHaveBeenCalledTimes(1)
    expect(operatorRefused(pools, pools.east)).toBe(true)
  })
})

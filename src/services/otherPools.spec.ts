import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, effectScope, shallowRef } from 'vue'
import { projectTable, unavailable, type TableStatus } from './beaconMarket'
import { observePoolOperator, openPoolFor, operatorRefused, usePoolReview } from './otherPools'
import { requestAdmissionRecoveryCheck, requestBatchRecoveryCheck, requestCheckedAdmissionCheck, requestRetiredBatchRecoveryCheck, type PoolCheckResult } from './poolCheck'

vi.mock('./poolCheck', () => ({
  requestBatchRecoveryCheck: vi.fn(), requestAdmissionRecoveryCheck: vi.fn(), requestCheckedAdmissionCheck: vi.fn(),
  requestRetiredBatchRecoveryCheck: vi.fn(),
}))
const check = vi.mocked(requestBatchRecoveryCheck)
const admissionCheck = vi.mocked(requestAdmissionRecoveryCheck)
const automaticCheck = vi.mocked(requestCheckedAdmissionCheck)
const retiredCheck = vi.mocked(requestRetiredBatchRecoveryCheck)
const round = 34_757_129
const failed = 'a'.repeat(64)
const renewed = 'b'.repeat(64)
const successor = 'c'.repeat(64)
const rejectedAt = 1797127733132
const recovery = { outpoint: 'd'.repeat(64) + ':0', rejectedAt, fundedAt: rejectedAt + 500, resumedAt: rejectedAt + 1000 }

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

let attempts: { done: (result: PoolCheckResult, aliases?: string[]) => void; cancel: ReturnType<typeof vi.fn> }[]
let admissions: typeof attempts
let automaticAdmissions: typeof attempts
let retired: typeof attempts
beforeEach(() => {
  vi.useFakeTimers()
  attempts = []
  admissions = []
  automaticAdmissions = []
  retired = []
  check.mockReset().mockImplementation((_evidence, _batch, done) => {
    const cancel = vi.fn()
    attempts.push({ done, cancel })
    return cancel
  })
  retiredCheck.mockReset().mockImplementation((_descriptor, _batch, done) => {
    const cancel = vi.fn()
    retired.push({ done, cancel })
    return cancel
  })
  admissionCheck.mockReset().mockImplementation((_evidence, _recovery, done) => {
    const cancel = vi.fn()
    admissions.push({ done, cancel })
    return cancel
  })
  automaticCheck.mockReset().mockImplementation((_evidence, _cutoff, done) => {
    const cancel = vi.fn()
    automaticAdmissions.push({ done, cancel })
    return cancel
  })
})
afterEach(() => vi.useRealTimers())

describe('shared operator recovery', () => {
  it('replays a rejected Direct draw even after its settled game has merged into the treasury', () => {
    const pools = { west: table('west') }
    const refused = table('main', failed, round)
    const descriptor = refused.receiptVault!
    descriptor.controlAssetId = 'd'.repeat(64) + '0200'
    descriptor.shareAssetId = 'd'.repeat(64) + '0100'
    descriptor.beacon = { ...descriptor.beacon, directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1,
      atomicLiquidity: 1, admissionProof: 1, drand: 'evmnet' }
    observePoolOperator(pools, refused)
    const snapshot = { ...table('main').poolEvidence!.snapshot, navSats: '0', valueSats: '330', outpoint: { txid: successor, vout: 1 } }
    const merged = { ...table('main'), receiptVault: descriptor, poolEvidence: { descriptor, snapshot }, available: false }
    observePoolOperator(pools, merged)
    expect(check).toHaveBeenCalledExactlyOnceWith(merged.poolEvidence, { txid: failed, round }, expect.any(Function))
    expect(operatorRefused(pools, pools.west)).toBe(true)
    attempts[0].done('verified', [failed])
    expect(operatorRefused(pools, pools.west)).toBe(false)
  })

  it('clears a retired vault refusal only after proving the exact batch and its final withdrawal', () => {
    const pools = { west: table('west') }
    const original = table('main', failed, round)
    const descriptor = original.receiptVault!
    const noHead = projectTable({ descriptor, snapshot: null, recent: [], status: 'unavailable' })
    const unknownIdentity = projectTable({
      descriptor: { ...descriptor, bootstrapTxid: successor }, snapshot: null, recent: [], status: 'unavailable',
    })
    observePoolOperator(pools, noHead)
    expect(retiredCheck).not.toHaveBeenCalled()
    observePoolOperator(pools, original)
    observePoolOperator(pools, unknownIdentity)
    expect(retiredCheck).not.toHaveBeenCalled()
    observePoolOperator(pools, noHead)
    observePoolOperator(pools, noHead)
    expect(retiredCheck).toHaveBeenCalledExactlyOnceWith(descriptor, { txid: failed, round }, expect.any(Function))
    expect(check).not.toHaveBeenCalled()
    retired[0].done('unavailable')
    expect(operatorRefused(pools, pools.west)).toBe(true)
    vi.advanceTimersByTime(29_999)
    observePoolOperator(pools, noHead)
    expect(retiredCheck).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    observePoolOperator(pools, noHead)
    retired[1].done('verified')
    expect(operatorRefused(pools, pools.west)).toBe(true)
    vi.advanceTimersByTime(30_000)
    observePoolOperator(pools, noHead)
    retired[2].done('verified', [failed, renewed])
    expect(operatorRefused(pools, pools.west)).toBe(false)
    observePoolOperator(pools, table('main', renewed, round))
    expect(operatorRefused(pools, pools.west)).toBe(false)
  })

  it('ignores a terminal recovery result after a newer refusal was observed', () => {
    const pools = { west: table('west') }
    const original = table('main', failed, round)
    const noHead = projectTable({ descriptor: original.receiptVault!, snapshot: null, recent: [], status: 'unavailable' })
    observePoolOperator(pools, original)
    observePoolOperator(pools, noHead)
    observePoolOperator(pools, original)
    expect(retired[0].cancel).not.toHaveBeenCalled()
    observePoolOperator(pools, table('main', renewed, round + 1))
    expect(retired[0].cancel).toHaveBeenCalledTimes(1)
    retired[0].done('verified', [failed])
    expect(operatorRefused(pools, pools.west)).toBe(true)
    observePoolOperator(pools, noHead)
    expect(retiredCheck).toHaveBeenLastCalledWith(original.receiptVault, { txid: renewed, round: round + 1 }, expect.any(Function))
  })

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

  it('ignores verified renewal aliases without cancelling a new check for the same round', () => {
    const pools = { west: table('west') }
    const original = table('main', failed, round)
    const renewal = { ...table('main', renewed, round), settlementDelayed: true }
    const idle = table('main')
    observePoolOperator(pools, original)
    observePoolOperator(pools, renewal)
    observePoolOperator(pools, idle)
    expect(check).toHaveBeenCalledExactlyOnceWith(idle.poolEvidence, { txid: failed, round }, expect.any(Function))
    attempts[0].done('verified', [failed, renewed])
    expect(operatorRefused(pools, pools.west)).toBe(false)

    observePoolOperator(pools, renewal)
    expect(operatorRefused(pools, pools.west)).toBe(false)
    expect(openPoolFor(pools, renewal, 0, 500)).toMatchObject({ id: 'west' })
    const unrelated = 'e'.repeat(64)
    const current = { ...table('main', unrelated, round), settlementDelayed: true }
    expect(openPoolFor(pools, current, 0, 500)).toBeUndefined()
    observePoolOperator(pools, current)
    expect(operatorRefused(pools, pools.west)).toBe(true)
    observePoolOperator(pools, idle)
    expect(check).toHaveBeenLastCalledWith(idle.poolEvidence, { txid: unrelated, round }, expect.any(Function))
    observePoolOperator(pools, renewal)
    expect(attempts[1].cancel).not.toHaveBeenCalled()
  })

  it('scopes verified aliases to their vault and round', () => {
    const first = { west: table('west') }
    const second = { west: table('west') }
    for (const pools of [first, second]) {
      observePoolOperator(pools, table('main', failed, round))
      observePoolOperator(pools, table('main'))
      attempts.at(-1)!.done('verified', [failed, renewed])
      expect(operatorRefused(pools, pools.west)).toBe(false)
    }
    observePoolOperator(first, table('spare', renewed, round))
    observePoolOperator(second, table('main', renewed, round + 1))
    expect(operatorRefused(first, first.west)).toBe(true)
    expect(operatorRefused(second, second.west)).toBe(true)
  })

  it('resolves an earlier rejected batch from proof when a later batch is already funded', () => {
    const pools = { east: table('east') }
    observePoolOperator(pools, table('main', failed, round))
    for (const [head, claimedRound] of [
      [renewed, round - 1], [renewed, round], [failed, round + 1], [renewed, 0x100000000],
    ] as const) {
      observePoolOperator(pools, { ...table('main', head, claimedRound), draw: undefined })
    }
    expect(check).not.toHaveBeenCalled()
    const funded = { ...table('main', successor, round + 1), draw: undefined }
    observePoolOperator(pools, funded)
    observePoolOperator(pools, funded)
    expect(check).toHaveBeenCalledExactlyOnceWith(funded.poolEvidence, { txid: failed, round }, expect.any(Function))
    expect(operatorRefused(pools, pools.east)).toBe(true)
    expect(admissionCheck).not.toHaveBeenCalled()
    expect(automaticCheck).not.toHaveBeenCalled()
    attempts[0].done('verified')
    expect(operatorRefused(pools, pools.east)).toBe(false)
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

  it.each([undefined, round + 1])('cancels a stale check when a new batch is rejected (funded round %s)', fundedRound => {
    const pools = { east: table('east') }
    const idle = table('main')
    observePoolOperator(pools, table('main', failed, round))
    observePoolOperator(pools, { ...table('main', successor, fundedRound), draw: undefined })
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

  it('clears only a previously observed idle hold after independently checking its fresh proof', () => {
    const pools = { west: table('west') }
    const { descriptor, snapshot } = table('main').poolEvidence!
    const state = { descriptor, snapshot, recent: [] }
    const held = projectTable({ ...state, status: 'paused', admissionPause: 'unsupported-proof', admissionRejectedAt: rejectedAt })
    const ready = projectTable({ ...state, status: 'ready', admissionRecovery: recovery })
    observePoolOperator(pools, held)
    observePoolOperator(pools, { ...ready, admissionRecovery: undefined })
    observePoolOperator(pools, { ...ready, admissionRecovery: { ...recovery, rejectedAt: rejectedAt - 1 } })
    observePoolOperator(pools, { ...ready, poolEvidence: table('west').poolEvidence })
    expect(admissionCheck).not.toHaveBeenCalled()
    observePoolOperator(pools, ready)
    observePoolOperator(pools, ready)
    expect(admissionCheck).toHaveBeenCalledExactlyOnceWith(ready.poolEvidence, recovery, expect.any(Function))
    expect(automaticAdmissions[0].cancel).toHaveBeenCalledTimes(1)
    expect(operatorRefused(pools, pools.west)).toBe(true)
    admissions[0].done('verified')
    observePoolOperator(pools, held)
    expect(operatorRefused(pools, pools.west)).toBe(false)
  })

  it('checks later indexed admission and settlement only on a ready idle vault with an observed cutoff', () => {
    const pools = { west: table('west') }
    const { descriptor, snapshot } = table('main').poolEvidence!
    const state = { descriptor, snapshot, recent: [] }
    const paused = { ...state, status: 'paused', admissionPause: 'unsupported-proof' } as const
    const ready = projectTable({ ...state, status: 'ready' })

    observePoolOperator(pools, projectTable(paused))
    observePoolOperator(pools, ready)
    expect(automaticCheck).not.toHaveBeenCalled()
    observePoolOperator(pools, projectTable({ ...paused, admissionRejectedAt: rejectedAt }))
    observePoolOperator(pools, projectTable({ ...state, status: 'unavailable' }))
    const differentVault = projectTable({ ...state, status: 'ready', descriptor: { ...descriptor, bootstrapTxid: renewed } })
    observePoolOperator(pools, differentVault)
    const changedShares = projectTable({ ...state, status: 'ready', descriptor: { ...descriptor, shareAssetId: 'other' } })
    observePoolOperator(pools, changedShares)
    expect(automaticCheck).not.toHaveBeenCalled()

    observePoolOperator(pools, ready)
    observePoolOperator(pools, ready)
    expect(automaticCheck).toHaveBeenCalledExactlyOnceWith(ready.poolEvidence, rejectedAt, expect.any(Function))
    automaticAdmissions[0].done('unavailable')
    observePoolOperator(pools, ready)
    expect(automaticCheck).toHaveBeenCalledTimes(1)
    expect(operatorRefused(pools, pools.west)).toBe(true)
    vi.advanceTimersByTime(30_000)
    observePoolOperator(pools, ready)
    automaticAdmissions[1].done('verified')
    expect(operatorRefused(pools, pools.west)).toBe(false)
  })

  it('ignores a late automatic proof after a newer hold and checks after the newer cutoff instead', () => {
    const pools = { west: table('west') }
    const ready = { ...table('main'), admissionRecoveryReady: true }
    const held = { ...table('main'), admissionPause: 'unsupported-proof' as const, admissionRejectedAt: rejectedAt }
    observePoolOperator(pools, held)
    observePoolOperator(pools, ready)
    const later = rejectedAt + 500
    observePoolOperator(pools, { ...held, admissionRejectedAt: later })
    expect(automaticAdmissions[0].cancel).toHaveBeenCalledTimes(1)
    automaticAdmissions[0].done('verified')
    expect(operatorRefused(pools, pools.west)).toBe(true)
    vi.advanceTimersByTime(30_000)
    observePoolOperator(pools, ready)
    expect(automaticCheck).toHaveBeenLastCalledWith(ready.poolEvidence, later, expect.any(Function))
    automaticAdmissions[1].done('verified')
    expect(operatorRefused(pools, pools.west)).toBe(false)
  })

  it('requires the exact rejected batch to recover before accepting automatic admission evidence', () => {
    const pools = { west: table('west') }
    const ready = { ...table('main'), admissionRecoveryReady: true }
    observePoolOperator(pools, { ...table('main'), admissionPause: 'unsupported-proof', admissionRejectedAt: rejectedAt })
    observePoolOperator(pools, ready)
    observePoolOperator(pools, table('main', failed, round))
    expect(automaticAdmissions[0].cancel).toHaveBeenCalledTimes(1)
    automaticAdmissions[0].done('verified')
    observePoolOperator(pools, ready)
    expect(check).toHaveBeenCalledExactlyOnceWith(ready.poolEvidence, { txid: failed, round }, expect.any(Function))
    expect(automaticCheck).toHaveBeenCalledTimes(1)
    attempts[0].done('verified')
    expect(operatorRefused(pools, pools.west)).toBe(true)
    vi.advanceTimersByTime(30_000)
    observePoolOperator(pools, ready)
    automaticAdmissions[1].done('verified')
    expect(operatorRefused(pools, pools.west)).toBe(false)
  })

  it('cancels a recovery check for an older hold and ignores a late worker reply', () => {
    const pools = { west: table('west') }
    const ready = { ...table('main'), admissionRecovery: recovery }
    const held = { ...table('main'), admissionPause: 'unsupported-proof' as const, admissionRejectedAt: rejectedAt }
    observePoolOperator(pools, held)
    observePoolOperator(pools, ready)
    const later = rejectedAt + 3000
    observePoolOperator(pools, { ...held, admissionRejectedAt: later })
    expect(admissions[0].cancel).toHaveBeenCalledTimes(1)
    admissions[0].done('verified')
    vi.advanceTimersByTime(30_000)
    observePoolOperator(pools, ready)
    expect(admissionCheck).toHaveBeenCalledTimes(1)
    expect(operatorRefused(pools, pools.west)).toBe(true)
    observePoolOperator(pools, {
      ...ready,
      admissionRecovery: { ...recovery, outpoint: 'e'.repeat(64) + ':0', rejectedAt: later, fundedAt: later + 500, resumedAt: later + 1000 },
    })
    admissions[1].done('verified')
    expect(operatorRefused(pools, pools.west)).toBe(false)
  })

  it('keeps recommendations paused on an index mismatch and retries without reloading', () => {
    const pools = { west: table('west') }
    const idle = { ...table('main'), admissionRecovery: recovery }
    observePoolOperator(pools, { ...table('main'), admissionPause: 'unsupported-proof', admissionRejectedAt: rejectedAt })
    observePoolOperator(pools, idle)
    admissions[0].done('mismatch')
    observePoolOperator(pools, idle)
    expect(admissionCheck).toHaveBeenCalledTimes(1)
    expect(operatorRefused(pools, pools.west)).toBe(true)
    vi.advanceTimersByTime(30_000)
    observePoolOperator(pools, idle)
    admissions[1].done('verified')
    expect(operatorRefused(pools, pools.west)).toBe(false)
  })

  it('requires both the funded batch and admission recovery when both were observed', () => {
    const pools = { west: table('west') }
    observePoolOperator(pools, table('main', failed, round))
    observePoolOperator(pools, { ...table('main'), admissionPause: 'unsupported-proof', admissionRejectedAt: rejectedAt })
    const idle = { ...table('main'), admissionRecovery: recovery }
    observePoolOperator(pools, idle)
    expect(check).toHaveBeenCalledExactlyOnceWith(idle.poolEvidence, { txid: failed, round }, expect.any(Function))
    expect(admissionCheck).not.toHaveBeenCalled()
    attempts[0].done('verified')
    expect(operatorRefused(pools, pools.west)).toBe(true)
    observePoolOperator(pools, idle)
    admissions[0].done('verified')
    expect(operatorRefused(pools, pools.west)).toBe(false)
  })

  it.each([
    { outpoint: 'bad' },
    { outpoint: 'd'.repeat(64) + ':4294967296' },
    { fundedAt: rejectedAt },
    { resumedAt: recovery.fundedAt - 1 },
    { resumedAt: recovery.fundedAt + 900_001 },
  ])('ignores malformed admission recovery %o', override => {
    const { descriptor, snapshot } = table('main').poolEvidence!
    const state = { descriptor, snapshot, recent: [], status: 'ready' as const }
    expect(projectTable({ ...state, admissionRecovery: { ...recovery, ...override } }).admissionRecovery).toBeUndefined()
    expect(projectTable({ ...state, admissionRecovery: recovery }, snapshot, { direct: true }).admissionRecovery).toBeUndefined()
  })
})

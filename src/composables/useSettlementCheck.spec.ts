import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, shallowRef } from 'vue'
import type { BeaconReceiptEvidence, FlipReceipt } from 'arkade-coinflip/beacon-vault'
import type { TableStatus } from '@/services/beaconMarket'
import type { SettledReceiptLookup } from '@/services/beaconReceiptLookup'
import { requestSettlementCheck } from '@/services/poolCheck'
import { useSettlementCheck } from './useSettlementCheck'

vi.mock('@/services/poolCheck', () => ({ requestSettlementCheck: vi.fn() }))

const receipt = { orderTxid: 'a'.repeat(64), txid: 'b'.repeat(64) } as FlipReceipt
const evidence = { orderTxid: receipt.orderTxid, settlementTxid: receipt.txid } as BeaconReceiptEvidence
const run = vi.mocked(requestSettlementCheck)
const start = () => {
  const scope = effectScope()
  const descriptor = { controlAssetId: 'c'.repeat(64), beacon: { games: 2 } }
  const status = shallowRef({ receiptVault: descriptor } as TableStatus)
  const check = scope.run(() => useSettlementCheck(shallowRef(null), status))!
  return { scope, status, ...check }
}
afterEach(() => vi.resetAllMocks())

describe('Guest settlement replay', () => {
  it('continues the requested check when the receipt arrives before the pool', async () => {
    const scope = effectScope()
    const vault = { controlAssetId: 'c'.repeat(68), beacon: { games: 2 } } as NonNullable<TableStatus['receiptVault']>
    const status = shallowRef<TableStatus>()
    const { verifyProof, proofResult, resetProof } = scope.run(() => useSettlementCheck(shallowRef(null), status))!
    await verifyProof(receipt)
    resetProof()
    status.value = { receiptVault: vault } as TableStatus
    await nextTick()
    expect(run).not.toHaveBeenCalled()
    status.value = undefined
    await nextTick()
    await verifyProof(receipt)
    expect(proofResult.value?.label).toContain('unavailable')
    status.value = { receiptVault: vault } as TableStatus
    await nextTick()
    expect(run).toHaveBeenCalledExactlyOnceWith(vault, receipt, expect.any(Function))
    run.mock.calls[0][2](evidence)
    expect(proofResult.value?.evidence).toBe(evidence)
    scope.stop()
  })

  it('uses the saved vault for a looked-up historical receipt across a change of active pool', async () => {
    const scope = effectScope()
    const vault = { controlAssetId: 'c'.repeat(68), beacon: { games: 2 } } as NonNullable<TableStatus['receiptVault']>
    const lookup = shallowRef<SettledReceiptLookup>({ status: 'settled', receipt, receiptVault: vault })
    const status = shallowRef<TableStatus>()
    const { verifyProof, proofResult } = scope.run(() => useSettlementCheck(shallowRef(null), status, lookup))!
    await verifyProof({ ...receipt })
    expect(run).not.toHaveBeenCalled()
    expect(proofResult.value?.label).toContain('unavailable')
    await verifyProof(receipt)
    expect(run).toHaveBeenLastCalledWith(vault, receipt, expect.any(Function))
    const active = { ...vault, controlAssetId: 'e'.repeat(68), beacon: { ...vault.beacon, drand: 'evmnet' as const } }
    status.value = { receiptVault: active } as TableStatus
    await nextTick()
    run.mock.calls[0][2](evidence)
    expect(proofResult.value?.evidence).toBe(evidence)
    await verifyProof(receipt)
    expect(run).toHaveBeenLastCalledWith(vault, receipt, expect.any(Function))
    await verifyProof({ ...receipt })
    expect(run).toHaveBeenCalledTimes(2)
    expect(proofResult.value?.label).toContain('does not match')
    scope.stop()
  })

  it('keeps the replay across head updates but cancels it on a vault change', async () => {
    const stop = vi.fn()
    run.mockReturnValue(stop)
    const { verifyProof, proofResult, scope, status } = start()
    await verifyProof(receipt)
    status.value = { ...status.value, poolHead: 'd'.repeat(64), receiptVault: { ...status.value.receiptVault! } }
    await nextTick()
    expect(stop).not.toHaveBeenCalled()
    run.mock.calls[0][2](evidence)
    expect(proofResult.value?.evidence).toBe(evidence)
    status.value = { ...status.value, receiptVault: undefined }
    await nextTick()
    expect(stop).toHaveBeenCalledOnce()
    expect(proofResult.value).toBeUndefined()
    await verifyProof(receipt)
    expect(run).toHaveBeenCalledOnce()
    expect(proofResult.value?.label).toContain('unavailable')
    scope.stop()
  })

  it('ignores late responses after another receipt is selected or the table closes', async () => {
    const stop = vi.fn()
    run.mockReturnValue(stop)
    const { verifyProof, proofResult, scope } = start()
    await verifyProof(receipt)
    const other = { ...receipt, orderTxid: 'd'.repeat(64) }
    await verifyProof(other)
    expect(stop).toHaveBeenCalledOnce()
    run.mock.calls[0][2](evidence)
    expect(proofResult.value).toMatchObject({ receipt: other, checking: true })
    run.mock.calls[1][2]('mismatch')
    expect(proofResult.value?.label).toContain('does not match')
    expect(proofResult.value?.evidence).toBeUndefined()
    scope.stop()
    expect(stop).toHaveBeenCalledTimes(2)
    run.mock.calls[1][2](evidence)
    expect(proofResult.value).toBeUndefined()
  })
})

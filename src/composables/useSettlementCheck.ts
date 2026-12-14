import { onScopeDispose, shallowRef, watch, type Ref } from 'vue'
import type { Wallet } from '@arkade-os/sdk'
import { sameFlipReceipt, type FlipReceipt } from 'arkade-coinflip/beacon-market'
import type { BeaconReceiptEvidence } from 'arkade-coinflip/beacon-vault'
import { lookupBeaconReceipt, type SettledReceiptLookup } from '@/services/beaconReceiptLookup'
import { requestSettlementCheck } from '@/services/poolCheck'
import type { TableStatus } from '@/services/beaconMarket'

interface Check {
  receipt: FlipReceipt
  label: string
  checking?: boolean
  evidence?: BeaconReceiptEvidence
}

const verified = 'Verified the signature, ticket, draw and settlement outputs.'
const mismatch = 'The receipt does not match an indexed settlement.'
const unavailable = 'The draw matches. Settlement verification is unavailable. Try again.'

export function useSettlementCheck(wallet: Ref<Wallet | null>, status: Ref<TableStatus | undefined>, lookup?: Ref<SettledReceiptLookup | undefined>) {
  const proofResult = shallowRef<Check>()
  let cancel: (() => void) | undefined
  let awaitingVault: FlipReceipt | undefined
  function resetProof() {
    proofResult.value = undefined
    awaitingVault = undefined
    cancel?.()
    cancel = undefined
  }
  onScopeDispose(resetProof)
  watch(wallet, resetProof)
  watch(() => wallet.value ? null : JSON.stringify(status.value?.receiptVault), (next, previous) => {
    // The receipt link can load before the table. Continue only the check
    // the visitor requested. Never switch an active replay to another vault.
    if (previous === undefined && next && awaitingVault) {
      void verifyProof(awaitingVault)
      return
    }
    if (previous === undefined && next && proofResult.value?.receipt === lookup?.value?.receipt &&
        lookup?.value?.receiptVault) return
    resetProof()
  })

  function showSettlement(receipt: FlipReceipt, evidence?: BeaconReceiptEvidence) {
    resetProof()
    proofResult.value = { receipt, evidence, label: verified }
  }

  async function verifyProof(receipt: FlipReceipt) {
    resetProof()
    let active = { receipt, label: 'Checking the indexed settlement…', checking: true }
    proofResult.value = active
    const finish = (label: string, evidence?: BeaconReceiptEvidence) => {
      if (proofResult.value === active) proofResult.value = { receipt, label, evidence }
    }
    const connected = wallet.value
    if (!connected) {
      const saved = lookup?.value
      const descriptor = (saved?.receipt === receipt ? saved.receiptVault : undefined) ??
        status.value?.receiptVaults?.get(receipt.orderTxid) ?? status.value?.receiptVault
      if (!descriptor) {
        awaitingVault = receipt
        return finish('Settlement verification is unavailable. It will resume when the pool details load.')
      }
      if (descriptor.beacon.drand !== receipt.drand) return finish(mismatch)
      cancel = requestSettlementCheck(descriptor, receipt, result => {
        if (result === 'unavailable') finish(unavailable)
        else if (result === 'mismatch') finish(mismatch)
        else finish(verified, result)
      })
      return
    }
    // Both wallets can hit the indexer's rate limit together. Retry the
    // read once after the cooldown. Never resubmit or change the ticket.
    const replay = async (retry: boolean) => {
      if (proofResult.value !== active || wallet.value !== connected) return
      try {
        const found = await lookupBeaconReceipt(receipt.orderTxid, connected)
        if (found.status === 'pending') finish(unavailable)
        else if (found.status === 'settled' && sameFlipReceipt(found.receipt, receipt)) finish(verified, found.evidence)
        else finish(mismatch)
      } catch (error) {
        if (proofResult.value !== active || wallet.value !== connected) return
        if (!retry || !(error instanceof Error) ||
            !/indexer request failed|network request failed|failed to fetch|\b429\b/i.test(error.message)) return finish(unavailable)
        active = { ...active, label: 'Arkade is busy. Retrying this receipt in 10 seconds…' }
        proofResult.value = active
        const timer = setTimeout(() => { void replay(false) }, 10_000)
        cancel = () => clearTimeout(timer)
      }
    }
    await replay(true)
  }
  return { proofResult, resetProof, showSettlement, verifyProof }
}

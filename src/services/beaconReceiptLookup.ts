import type { Wallet } from '@arkade-os/sdk'
import type { BeaconAdmission } from 'arkade-coinflip/beacon-vault'
import { gameForBet, MAX_BATCH, MIN_STAKE, verifyFlipReceipt, type FlipReceipt } from 'arkade-coinflip/beacon-market'

type ReceiptStatus = { status: 'pending'; admission?: BeaconAdmission } | { status: 'refunded' } | { status: 'settled'; receipt: FlipReceipt }

function pending(orderTxid: string, details?: BeaconAdmission): ReceiptStatus {
  if (!details) return { status: 'pending' }
  const { round, slot, stakeSats, code } = details
  if (details.orderTxid !== orderTxid || !Number.isSafeInteger(round) || round < 1 ||
      !Number.isSafeInteger(slot) || slot < 0 || slot >= MAX_BATCH ||
      !Number.isSafeInteger(stakeSats) || stakeSats < MIN_STAKE || stakeSats > 1_000_000) {
    throw new Error('Invalid wager details.')
  }
  gameForBet(code)
  // Never pass outcome fields from an unverified pending response to the table.
  return { status: 'pending', admission: { orderTxid, round, slot, stakeSats, code } }
}

export async function lookupBeaconReceipt(input: string, wallet?: Wallet | null): Promise<ReceiptStatus> {
  const orderTxid = input.trim().toLowerCase()
  if (!/^[\da-f]{64}$/.test(orderTxid)) throw new Error('Enter the 64-character wager transaction ID.')
  if (wallet) {
    const { indexedTableReceipt } = await import('./beaconTable')
    let admission: BeaconAdmission | undefined
    const indexed = await indexedTableReceipt(wallet, orderTxid, details => { admission = details })
    if (!indexed) return pending(orderTxid, admission)
    if (indexed === 'refunded') return { status: 'refunded' }
    return { status: 'settled', receipt: indexed }
  }
  const base = process.env.VUE_APP_API_URL || ''
  const response = await fetch(`${base}/api/beacon/receipts/${orderTxid}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) })
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
    throw new Error('Receipt lookup is unavailable. Try again shortly.')
  }
  const result = await response.json() as Partial<ReceiptStatus> | null
  if (result?.status === 'pending') return pending(orderTxid, result.admission)
  if (result?.status === 'refunded') return { status: 'refunded' }
  if (result?.status === 'settled' && result.receipt?.orderTxid === orderTxid &&
      /^[\da-f]{64}$/.test(result.receipt.txid) && verifyFlipReceipt(result.receipt)) {
    return { status: 'settled', receipt: result.receipt }
  }
  throw new Error('The receipt could not be verified.')
}

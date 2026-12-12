import type { Wallet } from '@arkade-os/sdk'
import { indexedTableReceipt } from './beaconTable'
import { verifyFlipReceipt, type FlipReceipt } from 'arkade-coinflip/beacon-vault'

type ReceiptStatus = { status: 'pending' | 'refunded' } | { status: 'settled'; receipt: FlipReceipt }

export async function lookupBeaconReceipt(input: string, wallet?: Wallet | null): Promise<ReceiptStatus> {
  const orderTxid = input.trim().toLowerCase()
  if (!/^[\da-f]{64}$/.test(orderTxid)) throw new Error('Enter the 64-character wager transaction ID.')
  if (wallet) {
    const indexed = await indexedTableReceipt(wallet, orderTxid)
    if (!indexed) return { status: 'pending' }
    if (indexed === 'refunded') return { status: 'refunded' }
    return { status: 'settled', receipt: indexed }
  }
  const base = process.env.VUE_APP_API_URL || ''
  const response = await fetch(`${base}/api/beacon/receipts/${orderTxid}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) })
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
    throw new Error('Receipt lookup is unavailable. Try again shortly.')
  }
  const result = await response.json() as Partial<ReceiptStatus> | null
  if (result?.status === 'pending' || result?.status === 'refunded') return { status: result.status }
  if (result?.status === 'settled' && result.receipt?.orderTxid === orderTxid &&
      /^[\da-f]{64}$/.test(result.receipt.txid) && verifyFlipReceipt(result.receipt)) {
    return { status: 'settled', receipt: result.receipt }
  }
  throw new Error('The receipt could not be verified.')
}

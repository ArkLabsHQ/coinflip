import type { Wallet } from '@arkade-os/sdk'
import type { BeaconAdmission, BeaconReceiptEvidence } from 'arkade-coinflip/beacon-vault'
import { timeOfRound } from '@arkade-os/spellbook/quicknet-clock'
import { gameForBet, MAX_BATCH, MIN_STAKE, type FlipReceipt } from 'arkade-coinflip/beacon-market'

type Observations = Pick<BeaconReceiptEvidence, 'headTxid' | 'orderedAt' | 'admittedAt'>
export type WagerTimelineData = Observations & { round: number; drawAt: number }
type ReceiptStatus = { status: 'pending'; admission?: BeaconAdmission; timeline?: WagerTimelineData } |
  { status: 'refunded' } | { status: 'settled'; receipt: FlipReceipt; evidence?: BeaconReceiptEvidence }

function pending(orderTxid: string, details?: BeaconAdmission, observations?: Observations): ReceiptStatus {
  if (!details) return { status: 'pending' }
  const { round, slot, stakeSats, code } = details
  if (details.orderTxid !== orderTxid || !Number.isSafeInteger(round) || round < 1 || round > 0xffffffff ||
      !Number.isSafeInteger(slot) || slot < 0 || slot >= MAX_BATCH ||
      !Number.isSafeInteger(stakeSats) || stakeSats < MIN_STAKE || stakeSats > 1_000_000) {
    throw new Error('Invalid wager details.')
  }
  gameForBet(code)
  // Never pass outcome fields from an unverified pending response to the table.
  const admission = { orderTxid, round, slot, stakeSats, code }
  if (!observations) return { status: 'pending', admission }
  const { headTxid, orderedAt, admittedAt } = observations
  if (typeof headTxid !== 'string' || !/^[a-f0-9]{64}$/.test(headTxid) ||
      [orderedAt, admittedAt].some(t => t !== null && (!Number.isSafeInteger(t) || t <= 0 || t > 8640000000000))) {
    throw new Error('Invalid wager timeline.')
  }
  return { status: 'pending', admission, timeline: { headTxid, orderedAt, admittedAt, round, drawAt: timeOfRound(round) } }
}

export async function checkReceiptDraw(receipt: FlipReceipt) {
  const { verifyFlipReceipt } = await import('arkade-coinflip/beacon-receipt')
  return verifyFlipReceipt(receipt)
}

export async function lookupBeaconReceipt(input: string, wallet?: Wallet | null): Promise<ReceiptStatus> {
  const orderTxid = input.trim().toLowerCase()
  if (!/^[\da-f]{64}$/.test(orderTxid)) throw new Error('Enter the 64-character wager transaction ID.')
  if (wallet) {
    const { indexedTableReceipt } = await import('./beaconTable')
    let admission: BeaconAdmission | undefined
    let evidence: BeaconReceiptEvidence | undefined
    const indexed = await indexedTableReceipt(wallet, orderTxid, details => { admission = details }, observed => {
      if (observed.orderTxid === orderTxid) evidence = observed
    })
    if (!indexed) return pending(orderTxid, admission, evidence?.settlementTxid === null ? evidence : undefined)
    if (indexed === 'refunded') return { status: 'refunded' }
    return { status: 'settled', receipt: indexed, evidence: evidence?.settlementTxid === indexed.txid ? evidence : undefined }
  }
  const base = process.env.VUE_APP_API_URL || ''
  const response = await fetch(`${base}/api/beacon/receipts/${orderTxid}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) })
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
    throw new Error('Receipt lookup is unavailable. Try again shortly.')
  }
  const result = await response.json() as Partial<ReceiptStatus> | null
  if (result?.status === 'pending') return pending(orderTxid, result.admission, result.timeline)
  if (result?.status === 'refunded') return { status: 'refunded' }
  if (result?.status === 'settled' && result.receipt?.orderTxid === orderTxid &&
      /^[\da-f]{64}$/.test(result.receipt.txid) && await checkReceiptDraw(result.receipt)) {
    return { status: 'settled', receipt: result.receipt }
  }
  throw new Error('The receipt could not be verified.')
}

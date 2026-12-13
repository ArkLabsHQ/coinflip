import { arcadeApi } from './arcadeLane'
import { drawProofFor } from './drawProof'
import { guestRequest } from './guestRequest'
import type { Wallet } from '@arkade-os/sdk'
import type { BeaconAdmission, BeaconReceiptEvidence } from 'arkade-coinflip/beacon-vault'
import { timeOfRound } from '@arkade-os/spellbook/quicknet-clock'
import { gameForBet, MAX_BATCH, MIN_STAKE, type FlipReceipt } from 'arkade-coinflip/beacon-market'

type Observations = Pick<BeaconReceiptEvidence, 'headTxid' | 'orderedAt' | 'admittedAt'> & { drawProof?: unknown }
export type WagerTimelineData = Observations & { round: number; drawAt: number; drawProof?: ReturnType<typeof drawProofFor> }
type ReceiptStatus = { status: 'pending'; admission?: BeaconAdmission; timeline?: WagerTimelineData } |
  { status: 'refunded' } | { status: 'settled'; receipt: FlipReceipt; evidence?: BeaconReceiptEvidence }

export class ReceiptLookupUnavailable extends Error {
  constructor() { super('Receipt lookup is unavailable. Try again shortly.') }
}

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
  const drawProof = drawProofFor(round, observations.drawProof)
  return { status: 'pending', admission, timeline: { headTxid, orderedAt, admittedAt, round, drawAt: timeOfRound(round), drawProof } }
}

export async function checkReceiptDraw(receipt: FlipReceipt) {
  const { verifyFlipReceipt } = await import('arkade-coinflip/beacon-receipt')
  return verifyFlipReceipt(receipt)
}

export async function lookupBeaconReceipt(input: string, wallet?: Wallet | null, signal?: AbortSignal): Promise<ReceiptStatus> {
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
  let response: Response
  try { response = await guestRequest(`${arcadeApi}/api/beacon/receipts/${orderTxid}`, signal) }
  catch {
    signal?.throwIfAborted()
    throw new ReceiptLookupUnavailable()
  }
  signal?.throwIfAborted()
  if ([502, 503, 504].includes(response.status)) throw new ReceiptLookupUnavailable()
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
    throw new Error('Receipt lookup is unavailable. Try again shortly.')
  }
  let result: Partial<ReceiptStatus> | null
  try { result = await response.json() }
  catch (error) {
    signal?.throwIfAborted()
    if (error instanceof Error && ['AbortError', 'TimeoutError', 'TypeError'].includes(error.name)) throw new ReceiptLookupUnavailable()
    throw error
  }
  signal?.throwIfAborted()
  if (result?.status === 'pending') return pending(orderTxid, result.admission, result.timeline)
  if (result?.status === 'refunded') return { status: 'refunded' }
  if (result?.status === 'settled' && result.receipt?.orderTxid === orderTxid &&
      /^[\da-f]{64}$/.test(result.receipt.txid) && await checkReceiptDraw(result.receipt)) {
    return { status: 'settled', receipt: result.receipt }
  }
  throw new Error('The receipt could not be verified.')
}

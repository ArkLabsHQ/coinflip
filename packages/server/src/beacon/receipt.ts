import type { arkade } from '@arkade-os/sdk'
import type { BeaconProofRecord, Drand } from './proof.js'
import type { PoolGameDescriptor } from 'arkade-coinflip'
import { recoverBeaconReceipt, type BeaconAdmission, type BeaconReceiptEvidence, type FlipReceipt } from 'arkade-coinflip/dist/beacon-vault.js'

export type BeaconReceiptState =
  | { status: 'settled'; receipt: FlipReceipt; receiptVault?: PoolGameDescriptor }
  | { status: 'pending'; admission?: BeaconAdmission; timeline?: Pick<BeaconReceiptEvidence, 'orderedAt' | 'admittedAt' | 'headTxid' | 'headVout'> & { drawProof?: BeaconProofRecord; drand?: Drand } }
  | { status: 'refunded' }

export async function readIndexedReceipt(client: arkade.Arkade, descriptor: PoolGameDescriptor, orderTxid: string,
  drawProof?: (headTxid: string, round: number) => BeaconProofRecord | undefined): Promise<BeaconReceiptState> {
  let admission: BeaconAdmission | undefined
  let evidence: BeaconReceiptEvidence | undefined
  const recovered = await recoverBeaconReceipt(client, descriptor, orderTxid, event => {
    if (event.admission?.orderTxid === orderTxid) admission = event.admission
  }, observed => {
    if (observed.orderTxid === orderTxid && !observed.settlementTxid) evidence = observed
  })
  if (!recovered) {
    if (evidence && admission && evidence.round === admission.round && evidence.slot === admission.slot) {
      const { orderedAt, admittedAt, headTxid, headVout } = evidence
      return { status: 'pending', admission, timeline: { orderedAt, admittedAt, headTxid,
        ...(headVout !== undefined && { headVout }), ...(descriptor.beacon.drand && { drand: descriptor.beacon.drand }),
        drawProof: drawProof?.(headTxid, admission.round) } }
    }
    return { status: 'pending', admission }
  }
  if (recovered === 'refunded') return { status: 'refunded' }
  return { status: 'settled', receipt: recovered }
}

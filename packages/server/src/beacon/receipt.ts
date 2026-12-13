import type { arkade } from '@arkade-os/sdk'
import type { QuicknetProofRecord } from '@arkade-os/spellbook/quicknet'
import type { PoolGameDescriptor } from 'arkade-coinflip'
import { recoverBeaconReceipt, type BeaconAdmission, type BeaconReceiptEvidence, type FlipReceipt } from 'arkade-coinflip/dist/beacon-vault.js'

export type BeaconReceiptState =
  | { status: 'settled'; receipt: FlipReceipt; receiptVault?: PoolGameDescriptor }
  | { status: 'pending'; admission?: BeaconAdmission; timeline?: Pick<BeaconReceiptEvidence, 'orderedAt' | 'admittedAt' | 'headTxid'> & { drawProof?: QuicknetProofRecord } }
  | { status: 'refunded' }

export async function readIndexedReceipt(client: arkade.Arkade, descriptor: PoolGameDescriptor, orderTxid: string,
  drawProof?: (headTxid: string, round: number) => QuicknetProofRecord | undefined): Promise<BeaconReceiptState> {
  let admission: BeaconAdmission | undefined
  let evidence: BeaconReceiptEvidence | undefined
  const recovered = await recoverBeaconReceipt(client, descriptor, orderTxid, event => {
    if (event.admission?.orderTxid === orderTxid) admission = event.admission
  }, observed => {
    if (observed.orderTxid === orderTxid && !observed.settlementTxid) evidence = observed
  })
  if (!recovered) {
    if (evidence && admission && evidence.round === admission.round && evidence.slot === admission.slot) {
      const { orderedAt, admittedAt, headTxid } = evidence
      return { status: 'pending', admission, timeline: { orderedAt, admittedAt, headTxid, drawProof: drawProof?.(headTxid, admission.round) } }
    }
    return { status: 'pending', admission }
  }
  if (recovered === 'refunded') return { status: 'refunded' }
  return { status: 'settled', receipt: recovered }
}

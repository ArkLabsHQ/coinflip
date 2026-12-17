import type { BeaconReceiptEvidence } from 'arkade-coinflip/beacon-vault'
import type { PendingTicket } from './poolCheck'

export function matchesPendingTicket({ admission, timeline }: PendingTicket, indexed: BeaconReceiptEvidence) {
  return indexed.settlementTxid === null && indexed.settledAt === null &&
    indexed.headTxid === timeline.headTxid && (indexed.headVout ?? 0) === (timeline.headVout ?? 0) &&
    indexed.orderTxid === admission.orderTxid &&
    indexed.drand === admission.drand && indexed.drand === timeline.drand &&
    indexed.round === admission.round && indexed.round === timeline.round &&
    indexed.slot === admission.slot && indexed.stakeSats === admission.stakeSats && indexed.code === admission.code &&
    indexed.orderedAt === timeline.orderedAt && indexed.admittedAt === timeline.admittedAt && indexed.drawAt === timeline.drawAt
}

import { EVMNET, verifyStoredEvmnetProof, type EvmnetProofRecord } from '@arkade-os/spellbook/evmnet'
import { QUICKNET, verifyStoredQuicknetProof, type QuicknetProofRecord } from '@arkade-os/spellbook/quicknet'

export type Drand = 'evmnet' | undefined
export type BeaconProofRecord = QuicknetProofRecord | EvmnetProofRecord
export function beaconChainHash(drand: Drand) { return drand === 'evmnet' ? EVMNET.chainHash : QUICKNET.chainHash }
export function verifyBeaconProofRecord(round: number, stored: unknown, drand: Drand) {
  return drand === 'evmnet' ? verifyStoredEvmnetProof(round, stored) : verifyStoredQuicknetProof(round, stored)
}

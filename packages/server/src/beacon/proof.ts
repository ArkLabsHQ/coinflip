import { verifyStoredDrandProof, type DrandProofRecord } from '@arkade-os/spellbook/drand'
import { drandClock } from '@arkade-os/spellbook/drand-clock'

export type Drand = 'evmnet' | undefined
export type BeaconProofRecord = DrandProofRecord
export function beaconChainHash(drand: Drand) { return drandClock(drand ?? 'quicknet').chainHash }
export function verifyBeaconProofRecord(round: number, stored: unknown, drand: Drand) {
  return verifyStoredDrandProof(drand ?? 'quicknet', round, stored)
}

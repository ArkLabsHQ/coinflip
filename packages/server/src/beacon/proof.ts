import { verifyStoredDrandProof, type DrandProofRecord } from '@arkade-os/spellbook/drand'
import { drandClock } from '@arkade-os/spellbook/drand-clock'
import { beaconChain, type BeaconDrand } from 'arkade-coinflip/dist/drand-chain.js'

export type Drand = BeaconDrand
export type BeaconProofRecord = DrandProofRecord
export function beaconChainHash(drand: Drand) { return drandClock(beaconChain(drand)).chainHash }
export function verifyBeaconProofRecord(round: number, stored: unknown, drand: Drand) {
  return verifyStoredDrandProof(beaconChain(drand), round, stored)
}

import { drandProofUrl as proofUrl } from '@arkade-os/spellbook/drand-clock'
import { beaconChain, type BeaconDrand } from 'arkade-coinflip/dist/drand-chain.js'

export type DrandChain = BeaconDrand

export function drandLabel(drand: DrandChain) {
  return beaconChain(drand) === 'evmnet' ? 'evmnet' : 'Quicknet'
}

export function drandProofUrl(round: number, drand: DrandChain) {
  return proofUrl(beaconChain(drand), round)
}

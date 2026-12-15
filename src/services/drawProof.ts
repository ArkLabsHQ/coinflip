import { parseDrandProofRecord } from '@arkade-os/spellbook/drand-clock'
import { beaconChain } from 'arkade-coinflip/dist/drand-chain.js'
import type { DrandChain } from './drandChain'

export function drawProofFor(round: number, value: unknown, drand?: DrandChain) {
  return parseDrandProofRecord(beaconChain(drand), round, value)
}

import { parseDrandProofRecord } from '@arkade-os/spellbook/drand-clock'
import type { DrandChain } from './drandChain'

export function drawProofFor(round: number, value: unknown, drand?: DrandChain) {
  return parseDrandProofRecord(drand ?? 'quicknet', round, value)
}

import { drandProofUrl as proofUrl } from '@arkade-os/spellbook/drand-clock'

export type DrandChain = 'evmnet' | undefined

export function drandLabel(drand: DrandChain) {
  return drand === 'evmnet' ? 'evmnet' : 'Quicknet'
}

export function drandProofUrl(round: number, drand: DrandChain) {
  return proofUrl(drand ?? 'quicknet', round)
}

import { EVMNET, EVMNET_RELAYS } from '@arkade-os/spellbook/evmnet-clock'
import { QUICKNET, QUICKNET_RELAYS } from '@arkade-os/spellbook/quicknet-clock'

export type DrandChain = 'evmnet' | undefined

export function drandLabel(drand: DrandChain) {
  return drand === 'evmnet' ? 'evmnet' : 'Quicknet'
}

export function drandProofUrl(round: number, drand: DrandChain) {
  const [relay, hash] = drand === 'evmnet'
    ? [EVMNET_RELAYS[0], EVMNET.chainHash]
    : [QUICKNET_RELAYS[0], QUICKNET.chainHash]
  return `${relay}/${hash}/public/${round}`
}

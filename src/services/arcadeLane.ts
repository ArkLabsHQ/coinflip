import policy from './mutinynet.json'

export const hostedArcade = globalThis.location?.hostname === policy.site
export const poolId = policy.defaultPool
export const arcadeBase = (process.env.BASE_URL || '/').replace(/\/$/, '') + '/'
export const arcadeApi = (process.env.VUE_APP_API_URL || '').replace(/\/$/, '')

export function wagerJournalKey(network: string | undefined, publicKey: string) {
  if (!network) throw new Error('Wallet network is unavailable.')
  return 'coinflip:beacon-order:v1:' + network + ':' + publicKey + ':lane:' + poolId
}

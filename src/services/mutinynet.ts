import policy from './mutinynet.json'
import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'

export const MUTINYNET_SITE = policy.site
export const MUTINYNET_OPERATOR = policy.operator
export const MUTINYNET_PARTIAL_FILL = 'partialFill' in policy && policy.partialFill === 1 ? 1 : undefined

export function approvedActivation(vault: PoolGameDescriptor): boolean {
  return vault.network === 'mutinynet' && typeof vault.operatorUrl === 'string' &&
    vault.operatorUrl.replace(/\/$/, '') === MUTINYNET_OPERATOR &&
    vault.beacon?.elasticDirect === 1 && vault.beacon.partialFill === MUTINYNET_PARTIAL_FILL &&
    vault.shareAssetId === policy.shareAssets.elastic &&
    ['0000', '0200', '0300', '0400', '0500'].some(id => vault.controlAssetId === policy.shareAssets.elastic.slice(0, 64) + id) &&
    !!policy.activations.elastic &&
    vault.bootstrapTxid === policy.activations.elastic
}

export function acceptsDeployment(vault: PoolGameDescriptor, host = globalThis.location?.hostname) {
  return vault.beacon?.games === 2 && vault.beacon.elasticDirect === 1 &&
    (vault.beacon.partialFill === undefined || vault.beacon.partialFill === 1) &&
    (host !== MUTINYNET_SITE && vault.network === 'regtest' || approvedActivation(vault))
}

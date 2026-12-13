import policy from './mutinynet.json'
import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'

export const MUTINYNET_SITE = policy.site
export const MUTINYNET_OPERATOR = policy.operator
const activations = new Map(Object.entries(policy.activations))

export function approvedActivation(vault: PoolGameDescriptor, lane?: string) {
  if (vault.network !== 'mutinynet' || typeof vault.operatorUrl !== 'string' ||
      vault.operatorUrl.replace(/\/$/, '') !== MUTINYNET_OPERATOR) return false
  if (lane === undefined) return [...activations.values()].includes(vault.bootstrapTxid)
  return activations.has(lane) && activations.get(lane) === vault.bootstrapTxid
}

export function acceptsDeployment(vault: PoolGameDescriptor, lane: string, host = globalThis.location?.hostname) {
  return host !== MUTINYNET_SITE && vault.network !== 'mutinynet' || approvedActivation(vault, lane)
}

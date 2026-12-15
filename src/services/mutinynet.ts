import policy from './mutinynet.json'
import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'

export const MUTINYNET_SITE = policy.site
export const MUTINYNET_OPERATOR = policy.operator
const activations = new Map(Object.entries(policy.activations))
const historical = new Set(policy.historical)

function isMutinyNetVault(vault: PoolGameDescriptor) {
  return vault.network === 'mutinynet' && typeof vault.operatorUrl === 'string' &&
    vault.operatorUrl.replace(/\/$/, '') === MUTINYNET_OPERATOR
}

export function approvedActivation(vault: PoolGameDescriptor, lane?: string): boolean {
  if (!isMutinyNetVault(vault)) return false
  if (lane === undefined) return [...activations.keys()].some(id => approvedActivation(vault, id))
  if ((lane === 'elastic') !== (vault.beacon?.elasticDirect === 1)) return false
  return activations.has(lane) && activations.get(lane) === vault.bootstrapTxid
}

export function approvedHistoricalActivation(vault: PoolGameDescriptor) {
  return isMutinyNetVault(vault) && historical.has(vault.bootstrapTxid)
}

export function acceptsDeployment(vault: PoolGameDescriptor, lane: string, host = globalThis.location?.hostname) {
  return host !== MUTINYNET_SITE && vault.network !== 'mutinynet' || approvedActivation(vault, lane)
}

import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'
import { approvedActivation, approvedHistoricalActivation, MUTINYNET_OPERATOR } from './mutinynet'

const local = (host: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(host)

export function poolIndexTarget(descriptor: PoolGameDescriptor, host: string) {
  if (approvedActivation(descriptor) || approvedHistoricalActivation(descriptor)) return MUTINYNET_OPERATOR
  if (descriptor.network !== 'regtest' || !local(host)) return
  const url = new URL(descriptor.operatorUrl)
  if (local(url.hostname) && ['http:', 'https:'].includes(url.protocol) &&
      !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin
}

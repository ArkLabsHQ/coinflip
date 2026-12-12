import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'

const mutinynet = 'https://mutinynet.arkade.sh'
const activation = 'b9ee504c7b6dfe5771ed8e83ebcb19e7c63e2c545be10041fad0be7a30206c78'
const local = (host: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(host)

export function poolIndexTarget(descriptor: PoolGameDescriptor, host: string) {
  if (descriptor.network === 'mutinynet' && descriptor.bootstrapTxid === activation &&
      descriptor.operatorUrl.replace(/\/$/, '') === mutinynet) return mutinynet
  if (descriptor.network !== 'regtest' || !local(host)) return
  const url = new URL(descriptor.operatorUrl)
  if (local(url.hostname) && ['http:', 'https:'].includes(url.protocol) &&
      !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin
}

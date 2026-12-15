import policy from './mutinynet.json'

const root = (process.env.BASE_URL || '/').replace(/\/$/, '')
export const directOnly = globalThis.location?.hostname === policy.site
const defaultPool = directOnly ? policy.defaultPool : 'primary'
export const apiRoot = (process.env.VUE_APP_API_URL || '').replace(/\/$/, '')
export function validPool(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z][a-z0-9-]{0,23}$/.exec(id)?.[0] === id
}

export function poolFromPath(path: string) {
  if (!path.startsWith(root + '/lanes/')) return defaultPool
  const id = path.slice(root.length + 7).split('/')[0]
  if (!validPool(id) || (directOnly ? id !== 'elastic' && !Object.hasOwn(policy.activations, id) : id === 'primary')) throw new Error('Invalid pool address')
  return id
}

export function poolPrefix(id: string) {
  if (!validPool(id)) throw new Error('Invalid pool address')
  return id === defaultPool ? '' : '/lanes/' + id
}

export function poolLink(id: string, page: string, game?: unknown) {
  const base = root + poolPrefix(id) + '/'
  if (page === '/pool') return base + 'pool'
  return typeof game === 'string' ? base + '?game=' + encodeURIComponent(game) : base
}

export function poolDisplayName(id: string) {
  if (id === 'primary') return 'Main'
  if (id === 'paired') return 'Direct'
  if (id === 'direct' && policy.defaultPool === 'paired') return 'Direct archive'
  return id[0].toUpperCase() + id.slice(1)
}

// A full navigation selects a different vault. Never retarget an open transaction.
const path = globalThis.location?.pathname ?? '/'
export const poolId = poolFromPath(path)
export const archivedPool = directOnly && poolId !== defaultPool &&
  !(poolId === 'elastic' && Object.hasOwn(policy.activations, poolId))
const prefix = path.startsWith(root + '/lanes/') ? '/lanes/' + poolId : ''
export const arcadeBase = root + prefix + '/'
export const arcadeApi = apiRoot + prefix

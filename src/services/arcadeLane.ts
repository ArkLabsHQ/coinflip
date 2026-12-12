const root = (process.env.BASE_URL || '/').replace(/\/$/, '')
export const apiRoot = (process.env.VUE_APP_API_URL || '').replace(/\/$/, '')
export function validPool(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z][a-z0-9-]{0,23}$/.exec(id)?.[0] === id
}

export function poolFromPath(path: string) {
  if (!path.startsWith(root + '/lanes/')) return 'primary'
  const id = path.slice(root.length + 7).split('/')[0]
  if (!validPool(id) || id === 'primary') throw new Error('Invalid pool address')
  return id
}

export function poolPrefix(id: string) {
  if (!validPool(id)) throw new Error('Invalid pool address')
  return id === 'primary' ? '' : '/lanes/' + id
}

export function poolLink(id: string, page: string, game?: unknown) {
  const base = root + poolPrefix(id) + '/'
  if (page === '/pool') return base + 'pool'
  return typeof game === 'string' ? base + '?game=' + encodeURIComponent(game) : base
}

// A full navigation selects a different vault. Never retarget an open transaction.
export const poolId = poolFromPath(typeof location === 'undefined' ? '/' : location.pathname)
export const arcadeBase = root + poolPrefix(poolId) + '/'
export const arcadeApi = apiRoot + poolPrefix(poolId)

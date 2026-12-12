export interface NavTarget {
  name?: string | symbol | null
  meta?: { requiresWallet?: boolean }
  query?: Record<string, unknown>
}

export function setupReturnTo(target: unknown): '/' | '/bankroll' | '/pool' | '/classic' {
  return target === '/bankroll' || target === '/pool' || target === '/classic' ? target : '/'
}

export function setupDestination(target: unknown, poolView?: unknown): '/' | '/pool' | '/classic' | { path: '/bankroll'; query: { view: 'watch' | 'pool' } } {
  const destination = setupReturnTo(target)
  return destination === '/bankroll' ? { path: '/bankroll', query: { view: poolView === 'pool' ? 'pool' : 'watch' } } : destination
}

export function redirectFor(to: NavTarget, isWalletInitialized: boolean): string | ReturnType<typeof setupDestination> | null {
  if (to.meta?.requiresWallet && !isWalletInitialized) return to.name === 'play' ? '/setup?returnTo=/classic' : '/setup'
  if (to.name === 'setup' && isWalletInitialized) return setupDestination(to.query?.returnTo, to.query?.poolView)
  return null
}

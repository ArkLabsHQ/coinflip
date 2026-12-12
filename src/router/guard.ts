export function setupDestination(target: unknown, game?: unknown) {
  if (target === '/pool') return '/pool'
  if (typeof game === 'string') return { path: '/', query: { game } }
  return '/'
}

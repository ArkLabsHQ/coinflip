import type { PoolGameSnapshot } from 'arkade-coinflip'
import type { BeaconExecutorConfig } from 'arkade-coinflip/dist/beacon-executor.js'

export async function executorRenewalAttempt(
  executor: BeaconExecutorConfig & { fetch?: typeof globalThis.fetch }, watchIds: string[], outpoint: PoolGameSnapshot['outpoint'],
): Promise<'pending' | 'clear' | 'unknown'> {
  const key = `${outpoint.txid}:${outpoint.vout}`
  const request = executor.fetch ?? globalThis.fetch
  const url = executor.adminUrl.replace(/\/+$/, '')
  const states = await Promise.all(watchIds.map(async id => {
    try {
      const result = await request(`${url}/v1/admin/delegation/${id}/attempts?limit=20`, { signal: AbortSignal.timeout(2000) })
      if (!result.ok) return 'unknown'
      const body = await result.json() as { attempts?: { coins?: string[]; status: string }[] }
      if (!Array.isArray(body.attempts)) return 'unknown'
      return body.attempts.some(attempt => attempt.coins?.includes(key) &&
        (attempt.status === 'submitted' || attempt.status === 'succeeded')) ? 'pending' : 'clear'
    } catch {
      return 'unknown'
    }
  }))
  if (states.includes('pending')) return 'pending'
  return states.length && states.every(state => state === 'clear') ? 'clear' : 'unknown'
}

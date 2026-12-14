import { apiRoot, poolId, poolPrefix, validPool } from './arcadeLane'
import type { PublicState } from './beaconMarket'
import { acceptsDeployment } from './mutinynet'

async function get(path: string, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(6000)
  const response = await fetch(apiRoot + path, { cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  if (!response.ok) throw new Error('Pool information unavailable')
  return response.json()
}

export async function discoverWalletPools(signal?: AbortSignal) {
  const result = await get('/api/lanes', signal).catch(() => undefined) as { lanes?: unknown } | undefined
  signal?.throwIfAborted()
  const lanes = result?.lanes
  if (!Array.isArray(lanes) || !lanes.includes('primary') || !lanes.every(validPool)) {
    return { ids: [...new Set([poolId, 'primary'])], complete: false }
  }
  return { ids: [...new Set<string>([...lanes, poolId])], complete: true }
}

export async function readWalletPool(id: string, networkName: string | undefined, signal?: AbortSignal) {
  if (!networkName) return
  const state = await get(poolPrefix(id) + '/api/beacon', signal) as PublicState | null
  signal?.throwIfAborted()
  const descriptor = state?.descriptor
  if (descriptor?.network === networkName && descriptor.beacon?.games === 2 && acceptsDeployment(descriptor, id)) {
    return { id, descriptor, snapshot: state?.snapshot ?? null }
  }
}

export async function readWalletPools(networkName: string | undefined, signal?: AbortSignal) {
  if (!networkName) return []
  const { ids } = await discoverWalletPools(signal)
  const states = await Promise.all(ids.map(id => readWalletPool(id, networkName, signal).catch(() => undefined)))
  signal?.throwIfAborted()
  return states.filter(state => state !== undefined)
}

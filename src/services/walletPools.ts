import { apiRoot, directOnly, poolId, poolPrefix, validPool } from './arcadeLane'
import type { PublicState } from './beaconMarket'
import { acceptsDeployment } from './mutinynet'
import policy from './mutinynet.json'

// Activity can reuse the immutable deployment identity already seen on the
// table. Never reuse a balance, a head or admission status for a new action.
const historyVaults = new Map<string, NonNullable<PublicState['descriptor']>>()
export function rememberHistoryVault(id: string, descriptor: NonNullable<PublicState['descriptor']>) {
  if (descriptor.network === 'mutinynet' && descriptor.beacon.games === 2 && acceptsDeployment(descriptor, id)) {
    historyVaults.set(id, descriptor)
  }
}

const READ_TIMEOUT_MS = 6_000
const RATE_LIMIT_RETRY_MS = 1_000

function retryDelay(value: string | null) {
  if (!value) return RATE_LIMIT_RETRY_MS
  if (/^\d+$/.test(value)) return Number(value) * 1_000
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : RATE_LIMIT_RETRY_MS
}

function waitForRetry(delay: number, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, delay)
    function abort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

async function get(path: string, signal?: AbortSignal): Promise<unknown> {
  const deadline = performance.now() + READ_TIMEOUT_MS
  const timeout = AbortSignal.timeout(READ_TIMEOUT_MS)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const options = { cache: 'no-store', signal: requestSignal } as const
  requestSignal.throwIfAborted()
  let response = await fetch(apiRoot + path, options)
  if (response.status === 429) {
    const delay = retryDelay(response.headers.get('Retry-After'))
    void response.body?.cancel().catch(() => {})
    if (delay < deadline - performance.now()) {
      await waitForRetry(delay, requestSignal)
      requestSignal.throwIfAborted()
      response = await fetch(apiRoot + path, options)
    }
  }
  if (!response.ok) throw new Error('Pool information unavailable')
  return response.json()
}

export async function discoverWalletPools(signal?: AbortSignal) {
  if (directOnly) {
    signal?.throwIfAborted()
    return { ids: [policy.defaultPool, ...Object.keys(policy.activations).filter(id => id !== policy.defaultPool)], complete: true }
  }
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
  signal?.throwIfAborted()
  // Only pinned MutinyNet pools can ever be used here. Reading the registry
  // again on every history page can lose an entire lane on a partial response.
  const ids = networkName === 'mutinynet' ? Object.keys(policy.activations) : (await discoverWalletPools(signal)).ids
  const states = await Promise.all(ids.map(async id => {
    const descriptor = networkName === 'mutinynet' && historyVaults.get(id)
    if (descriptor) return { id, descriptor, snapshot: null }
    const state = await readWalletPool(id, networkName, signal).catch(() => undefined)
    if (state) rememberHistoryVault(id, state.descriptor)
    return state
  }))
  signal?.throwIfAborted()
  return states.filter(state => state !== undefined)
}

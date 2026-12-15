import { arcadeApi } from './arcadeLane'
import type { PublicState } from './beaconMarket'
import { acceptsDeployment } from './mutinynet'
import { shareAssets } from './mutinynet.json'

type Descriptor = NonNullable<PublicState['descriptor']>
let historyVault: Descriptor | undefined

function validVault(descriptor: Descriptor) {
  return descriptor.beacon?.games === 2 && descriptor.beacon.elasticDirect === 1 && acceptsDeployment(descriptor) &&
    (descriptor.network !== 'mutinynet' || descriptor.shareAssetId === shareAssets.elastic &&
      descriptor.controlAssetId === shareAssets.elastic.slice(0, 64) + '0000')
}

export function rememberHistoryVault(descriptor: Descriptor) {
  if (descriptor.network === 'mutinynet' && validVault(descriptor)) historyVault = descriptor
}

// Activity can reuse the pinned identity. A position always reads fresh indexed heads.
export async function readHistoryVault(networkName: string | undefined, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (networkName === 'mutinynet' && historyVault) return historyVault
  const descriptor = await readWalletPool(networkName, signal)
  if (descriptor) rememberHistoryVault(descriptor)
  return descriptor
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

export async function readWalletPool(networkName: string | undefined, signal?: AbortSignal) {
  if (!networkName) return
  const url = arcadeApi + '/api/beacon'
  const deadline = performance.now() + READ_TIMEOUT_MS
  const timeout = AbortSignal.timeout(READ_TIMEOUT_MS)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const options = { cache: 'no-store', signal: requestSignal } as const
  requestSignal.throwIfAborted()
  let response = await fetch(url, options)
  if (response.status === 429) {
    const delay = retryDelay(response.headers.get('Retry-After'))
    void response.body?.cancel().catch(() => {})
    if (delay < deadline - performance.now()) {
      await waitForRetry(delay, requestSignal)
      requestSignal.throwIfAborted()
      response = await fetch(url, options)
    }
  }
  if (!response.ok) throw new Error('Pool information unavailable')
  const state = await response.json() as PublicState | null
  signal?.throwIfAborted()
  const descriptor = state?.descriptor
  if (descriptor?.network === networkName && validVault(descriptor)) return descriptor
}

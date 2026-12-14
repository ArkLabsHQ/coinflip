import { apiRoot, arcadeApi, archivedPool } from './arcadeLane'
import { MUTINYNET_OPERATOR, MUTINYNET_SITE } from '@/services/mutinynet'
import { guestRequest, PublicReadRateLimit } from './guestRequest'

export interface WalletNetwork {
  network: string
  operatorUrl: string
  esploraUrl: string | null
}

export function endpoint(value: string, usePageHost = false): string {
  const url = new URL(value)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected an HTTP endpoint without credentials or query parameters')
  }
  if (usePageHost && typeof window !== 'undefined' && window.location.hostname &&
      ['localhost', '127.0.0.1'].includes(url.hostname)) url.hostname = window.location.hostname
  return url.toString().replace(/\/+$/, '')
}

function parseNetwork(value: WalletNetwork, usePageHost = false): WalletNetwork {
  if (!value || typeof value.network !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.network)) {
    throw new Error('Invalid wallet network')
  }
  const operatorUrl = endpoint(value.operatorUrl, usePageHost)
  if (onMutinyNetDeployment() && (value.network !== 'mutinynet' || operatorUrl !== MUTINYNET_OPERATOR)) {
    throw new Error('Wallet configuration does not match the MutinyNet deployment')
  }
  return {
    network: value.network,
    operatorUrl,
    esploraUrl: value.esploraUrl ? endpoint(value.esploraUrl, usePageHost) : null,
  }
}

function onMutinyNetDeployment() {
  return typeof location !== 'undefined' && location.hostname === MUTINYNET_SITE
}

function storageKey(publicKey: string, operatorUrl: string): string {
  return 'coinflip.verified-network.v1:' + encodeURIComponent(JSON.stringify([publicKey, endpoint(operatorUrl)]))
}

function checkStatus(response: Response, message: string) {
  if (response.ok) return
  const retry = response.headers.get('Retry-After')
  if (response.status === 429 || (response.status === 503 && retry)) throw new PublicReadRateLimit(retry)
  throw new Error(message)
}

export async function getWalletNetwork(publicKey: string, operatorUrl: string): Promise<WalletNetwork> {
  try {
    const response = await guestRequest((archivedPool ? apiRoot : arcadeApi) + '/api/network')
    checkStatus(response, 'Arcade network configuration is unavailable')
    return parseNetwork(await response.json(), true)
  } catch (failure) {
    if (!publicKey) throw failure
    const expected = onMutinyNetDeployment() ? MUTINYNET_OPERATOR : endpoint(operatorUrl)
    const cached = localStorage.getItem(storageKey(publicKey, expected))
    if (!cached) throw failure
    if (cached.length > 10_000) throw new Error('Saved wallet connection exceeds its size limit')
    const saved = parseNetwork(JSON.parse(cached))
    if (saved.operatorUrl !== expected) throw new Error('Saved connection does not match the wallet operator')
    try {
      const response = await fetch(saved.operatorUrl + '/v1/info', { signal: AbortSignal.timeout(12000) })
      checkStatus(response, 'The saved wallet operator is unavailable')
      if ((await response.json()).network !== saved.network) throw new Error('The saved wallet operator reports a different network')
    } catch (error) {
      if (failure instanceof PublicReadRateLimit &&
          (!(error instanceof PublicReadRateLimit) || error.retryAt < failure.retryAt)) throw failure
      throw error
    }
    return saved
  }
}

export function rememberWalletNetwork(publicKey: string, network: WalletNetwork): boolean {
  if (!publicKey) return false
  try {
    const verified = parseNetwork(network)
    localStorage.setItem(storageKey(publicKey, verified.operatorUrl), JSON.stringify(verified))
    return true
  } catch { return false }
}

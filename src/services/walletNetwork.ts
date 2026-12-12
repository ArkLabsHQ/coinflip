import { arcadeApi } from './arcadeLane'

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
  return {
    network: value.network,
    operatorUrl: endpoint(value.operatorUrl, usePageHost),
    esploraUrl: value.esploraUrl ? endpoint(value.esploraUrl, usePageHost) : null,
  }
}

function storageKey(publicKey: string, operatorUrl: string): string {
  return 'coinflip.verified-network.v1:' + encodeURIComponent(JSON.stringify([publicKey, endpoint(operatorUrl)]))
}

export async function getWalletNetwork(publicKey: string, operatorUrl: string): Promise<WalletNetwork> {
  try {
    const response = await fetch(arcadeApi + '/api/network', {
      signal: AbortSignal.timeout(8000), cache: 'no-store',
    })
    if (!response.ok) throw new Error('Arcade network configuration is unavailable')
    return parseNetwork(await response.json(), true)
  } catch (failure) {
    if (!publicKey) throw failure
    const cached = localStorage.getItem(storageKey(publicKey, operatorUrl))
    if (!cached) throw failure
    if (cached.length > 10_000) throw new Error('Saved wallet connection exceeds its size limit')
    const saved = parseNetwork(JSON.parse(cached))
    if (saved.operatorUrl !== endpoint(operatorUrl)) throw new Error('Saved connection does not match the wallet operator')
    const response = await fetch(saved.operatorUrl + '/v1/info', { signal: AbortSignal.timeout(12000) })
    if (!response.ok) throw new Error('The saved wallet operator is unavailable')
    if ((await response.json()).network !== saved.network) throw new Error('The saved wallet operator reports a different network')
    return saved
  }
}

export function rememberWalletNetwork(publicKey: string, network: WalletNetwork): boolean {
  if (!publicKey) return false
  try {
    localStorage.setItem(storageKey(publicKey, network.operatorUrl), JSON.stringify(parseNetwork(network)))
    return true
  } catch { return false }
}

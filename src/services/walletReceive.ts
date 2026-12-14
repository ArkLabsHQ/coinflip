import { createLnurlClient } from '@arkade-os/lnurl-client'
import { arkadeLnurl } from '@arkade-os/lnurl-client/arkade'
import type { Wallet } from '@arkade-os/sdk'
import { MUTINYNET_OPERATOR } from './mutinynet'

const domain = 'lnurl.mutinynet.arkade.sh'
const baseUrl = 'https://' + domain

export async function receiveLightningAddress(wallet: Wallet, signal: AbortSignal) {
  if (wallet.network.name !== 'mutinynet' || !('serverUrl' in wallet.arkProvider) ||
      wallet.arkProvider.serverUrl !== MUTINYNET_OPERATOR) throw new Error('Unsupported wallet network')

  const client = createLnurlClient({
    baseUrl,
    fetchImpl: (url, init) => {
      if (new URL(url).origin !== baseUrl) throw new Error('Unexpected Lightning address domain')
      return fetch(url, { ...init, signal, redirect: 'error', cache: 'no-store', credentials: 'omit' })
    },
  })
  const account = arkadeLnurl({ wallet, baseUrl, client })
  async function restoreOrClaim() {
    // The SDK restores ownership from the wallet identity, including a claim whose binding was interrupted.
    // A failed lookup must never be treated as evidence that the wallet needs a new name.
    let receiver = await account.owned({ refresh: true, signal })
    if (receiver && !receiver.lightningAddress) {
      const named = (await account.addresses()).find(row => row.status === 'active' && row.lightningAddress)
      if (named) receiver = await account.owned({ handle: named.handle, signal })
    }
    if (!receiver?.lightningAddress) {
      const rules = await account.capabilities()
      if (rules.domain !== domain || rules.requireApiKey || !rules.allocationModes.includes('random')) {
        throw new Error('Automatic names unavailable')
      }
      signal.throwIfAborted()
      receiver = receiver ? await receiver.upgrade() : await account.claim(undefined, { signal })
    }
    return receiver
  }
  // Main and North can be open at the same time. Serialize lookup and allocation across tabs.
  const receiver = navigator.locks
    ? await navigator.locks.request('coinflip:receive:' + domain, { signal }, restoreOrClaim)
    : await restoreOrClaim()
  signal.throwIfAborted()
  const address = receiver.lightningAddress
  if (!address || !/^[a-z0-9._-]{1,32}$/.test(receiver.handle) || address !== receiver.handle + '@' + domain) {
    throw new Error('Invalid Lightning address')
  }
  const request = await receiver.payRequest()
  if (new URL(request.callback).origin !== baseUrl ||
      !request.paymentOptions?.some(option => option.type === 'lightning' && option.available !== false)) {
    throw new Error('Lightning payments unavailable')
  }
  return { address, lnurl: receiver.lnurl }
}

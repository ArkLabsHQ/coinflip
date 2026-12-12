import type { SwapClient, Swap, Outcome } from '@arkade-os/swap'
import type { Wallet } from '@arkade-os/sdk'
import { decode } from 'light-bolt11-decoder'
import { hex } from '@scure/base'

interface SwapSession {
  lifetime: AbortController
  ready: Promise<SwapClient>
  client?: SwapClient
}

let active: SwapSession | null = null

function requireSession(): SwapSession {
  if (!active) throw new Error('Swap service is not connected')
  return active
}

export function initSwaps(wallet: Wallet): Promise<SwapClient> {
  const closing = destroySwaps()
  const lifetime = new AbortController()
  const { signal } = lifetime
  const ready = closing.then(async () => {
    signal.throwIfAborted()
    // Keep swap recovery active for connected wallets without loading it for guests.
    const [{ createSwapClient, IndexedDbAssetSwapRepository }, key] = await Promise.all([
      import('@arkade-os/swap'), wallet.identity.xOnlyPublicKey(),
    ])
    signal.throwIfAborted()
    const publicKey = hex.encode(key)
    const network = wallet.network.name ?? (await wallet.getArkadeInfo()).network
    signal.throwIfAborted()
    const client = createSwapClient({
      wallet,
      repository: new IndexedDbAssetSwapRepository('coinflip-swaps-' + network + '-' + publicKey),
    })
    session.client = client
    try {
      await client.ready
      signal.throwIfAborted()
      return client
    } catch (error) {
      if (active === session) await destroySwaps()
      throw error
    }
  })
  const session: SwapSession = { lifetime, ready }
  active = session
  return ready
}

export async function destroySwaps(): Promise<void> {
  const session = active
  active = null
  session?.lifetime.abort(new Error('Wallet disconnected'))
  await session?.client?.[Symbol.asyncDispose]()
}

export function requireSats(amount: number): bigint {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Enter a positive whole number of sats')
  return BigInt(amount)
}

/** Waiting ends with this view; cancelling observation never cancels a funded swap. */
export function waitForSwap(
  client: Pick<SwapClient, 'onUpdate'>,
  id: string,
  success: readonly Outcome[],
  signal: AbortSignal,
): Promise<Swap> {
  return new Promise((resolve, reject) => {
    let unsubscribe: (() => void) | undefined
    let finished = false
    const finish = (swap?: Swap, error?: Error) => {
      if (finished) return
      finished = true
      unsubscribe?.()
      signal.removeEventListener('abort', aborted)
      if (error) reject(error)
      else resolve(swap!)
    }
    const aborted = () => finish(undefined, signal.reason instanceof Error ? signal.reason : new Error('Stopped waiting for payment'))
    if (signal.aborted) { aborted(); return }
    signal.addEventListener('abort', aborted, { once: true })
    try {
      unsubscribe = client.onUpdate(({ swap, outcome }) => {
        if (swap.id !== id) return
        if (success.includes(outcome)) finish(swap)
        else if (['refunded', 'lapsed', 'failed', 'cancelled', 'needs_recovery'].includes(outcome)) {
          finish(undefined, new Error(swap.failure || swap.blockedReason || `Payment ${outcome.replace(/_/g, ' ')}`))
        }
      })
      if (finished) unsubscribe()
    } catch (error) { finish(undefined, error instanceof Error ? error : new Error(String(error))) }
  })
}

export async function createLnDeposit(amount: number) {
  const { ready, lifetime } = requireSession()
  const client = await ready
  lifetime.signal.throwIfAborted()
  const swap = await client.receive({ via: 'lightning', amount: requireSats(amount) })
  return { invoice: swap.artifact.bolt11, swap }
}

export function waitForDeposit(swap: Swap, signal: AbortSignal): Promise<Swap> {
  const session = requireSession()
  return session.ready.then(client => waitForSwap(client, swap.id, ['claimed'], AbortSignal.any([signal, session.lifetime.signal])))
}

export async function sendPayment(destination: string, amount?: number): Promise<void> {
  const { ready, lifetime } = requireSession()
  const client = await ready
  lifetime.signal.throwIfAborted()
  const result = await client.pay(destination, amount === undefined ? undefined : { amount: requireSats(amount) })
  if (result.kind === 'swap') {
    await waitForSwap(client, result.swap.id, ['paid', 'claimed', 'filled'], AbortSignal.any([lifetime.signal, AbortSignal.timeout(120_000)]))
  }
}

/** BOLT11 amount is millisats; do not round a fractional sat into a different payment. */
export function invoiceSats(invoice: string): number {
  try {
    const amount = decode(invoice.replace(/^lightning:/i, '')).sections.find(section => section.name === 'amount')
    if (!amount || !('value' in amount)) return 0
    const millisats = BigInt(String(amount.value))
    if (millisats % 1000n !== 0n || millisats <= 0n || millisats > BigInt(Number.MAX_SAFE_INTEGER) * 1000n) return 0
    return Number(millisats / 1000n)
  } catch { return 0 }
}

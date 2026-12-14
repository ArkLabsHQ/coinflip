interface InitialRead {
  expires: number
  result: Promise<Response | undefined>
}

declare global {
  interface Window { coinflipInitial?: Map<string, InitialRead> }
}

export class PublicReadRateLimit extends Error {
  readonly retryAt: number
  constructor(retryAfter: string | null, now = Date.now()) {
    super('The beacon table is busy. It will refresh automatically.')
    const after = retryAfter?.trim()
    const delay = after && (/^[0-9]+$/.test(after) ? Number(after) * 1_000 : Date.parse(after) - now)
    this.retryAt = now + Math.max(1_000, typeof delay === 'number' && Number.isFinite(delay) ? delay : 10_000)
  }
}

// The SDK exposes milliseconds on its HTTP errors. Keep the guest bundle
// independent of the SDK and recognize wrapped provider errors as well.
export function readRateLimit(error: unknown): PublicReadRateLimit | undefined {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++, error = error.cause) {
    if (error instanceof PublicReadRateLimit) return error
    const { status, retryAfterMs } = error as Error & { status?: number; retryAfterMs?: number }
    const hasDelay = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
    if (status === 429 || (status === 503 && hasDelay)) {
      return new PublicReadRateLimit(hasDelay ? String(Math.ceil(retryAfterMs / 1000)) : null)
    }
  }
}

export function guestRequest(url: string, signal?: AbortSignal): Promise<Response> {
  const prefetched = globalThis.window?.coinflipInitial
  const initial = prefetched?.get(url)
  prefetched?.delete(url)
  const fresh = () => fetch(url, {
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
  })
  if (!initial || performance.now() >= initial.expires) return fresh()
  return initial.result.then(response => {
    signal?.throwIfAborted()
    // Let the caller honor Retry-After instead of immediately repeating a rate-limited prefetch.
    if (response?.ok || response?.status === 429 || (response?.status === 503 && response.headers.has('Retry-After'))) return response
    if (performance.now() < initial.expires) return fresh()
    throw new Error('Public data is unavailable. Try again shortly.')
  })
}

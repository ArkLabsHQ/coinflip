interface InitialRead {
  expires: number
  result: Promise<Response | undefined>
}

declare global {
  interface Window { coinflipInitial?: Map<string, InitialRead> }
}

export function guestRequest(url: string, signal?: AbortSignal): Promise<Response> {
  const initial = window.coinflipInitial?.get(url)
  window.coinflipInitial?.delete(url)
  const fresh = () => fetch(url, {
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
  })
  if (!initial || performance.now() >= initial.expires) return fresh()
  return initial.result.then(response => {
    signal?.throwIfAborted()
    if (response?.ok) return response
    if (performance.now() < initial.expires) return fresh()
    throw new Error('Public data is unavailable. Try again shortly.')
  })
}

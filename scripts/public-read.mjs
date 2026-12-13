import { setTimeout as sleep } from 'node:timers/promises'

const retryableStatus = new Set([502, 503, 504])
const connectionErrors = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
])

function retryAfter(value, now) {
  if (/^\d+$/.test(value ?? '')) {
    const seconds = Number(value)
    if (seconds > Number.MAX_SAFE_INTEGER / 1000) return { value: 'out-of-range', delayMs: Infinity }
    return { value: String(seconds), delayMs: seconds * 1000 }
  }
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value ?? '')) return
  const date = new Date(value)
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value) {
    return { value, delayMs: Math.max(0, date.getTime() - now) }
  }
}

export function reportPublicReadFailure(failure) {
  console.error(JSON.stringify({ publicReadFailure: failure }))
}

function failureFor(url, source, status, retryAfterValue, start, now, details) {
  const { pathname: path, origin } = new URL(url)
  return {
    source, origin, path, status, retryAfter: retryAfterValue?.value ?? null,
    elapsedMs: Math.max(0, Math.round(now() - start)), ...details,
  }
}

export async function readPublicJson(url, {
  fetcher = fetch, report = reportPublicReadFailure, wait = sleep,
  now = () => performance.now(), wallNow = Date.now, timeoutMs = 10_000,
} = {}) {
  const deadline = now() + timeoutMs
  let lastFailure
  for (let attempt = 1; attempt <= 3; attempt++) {
    const start = now()
    const remaining = deadline - start
    if (remaining <= 0 && lastFailure) throw lastFailure
    let response, error
    try {
      if (remaining <= 0) throw new DOMException('Public read deadline elapsed', 'TimeoutError')
      response = await fetcher(url, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(Math.ceil(remaining)),
      })
      if (response.ok) return await response.json()
    } catch (caught) {
      error = caught
    }

    const status = response?.status ?? null
    const retry = retryAfter(response?.headers.get('retry-after'), wallNow())
    const code = error?.cause?.code
    const connection = !response && connectionErrors.has(code)
    const reason = response?.ok ? 'body' : response ? 'http' :
      connection ? code : error?.name === 'TimeoutError' ? 'timeout' : 'fetch'
    const delay = Math.max(250 * attempt, retry?.delayMs ?? 0)
    const retryInMs = attempt < 3 && (connection || retryableStatus.has(status)) && now() + delay < deadline
      ? delay : null
    const failure = failureFor(url, 'node', status, retry, start, now, { attempt, reason, retryInMs })
    lastFailure = new Error(`Public GET ${failure.path} failed (HTTP ${status ?? 'unavailable'}, ${reason})`)
    report(failure)
    if (response && !response.ok) void response.body?.cancel().catch(() => undefined)
    if (retryInMs === null) throw lastFailure
    await wait(retryInMs)
  }
}

// Observe the application's real requests without intercepting or replaying them.
export function observePublicReads(context, {
  track, sample, report = reportPublicReadFailure, now = () => performance.now(), wallNow = Date.now,
}) {
  const starts = new WeakMap()
  const failures = []
  context.on('request', request => {
    if (request.method() === 'GET' && track(new URL(request.url()), request)) starts.set(request, now())
  })
  const record = (request, status, retry, reason) => {
    const start = starts.get(request)
    if (start === undefined) return
    const failure = failureFor(request.url(), 'browser', status, retry, start, now, { sample, reason })
    failures.push(failure)
    report(failure)
  }
  context.on('response', response => {
    const status = response.status()
    if (status >= 400) {
      record(response.request(), status, retryAfter(response.headers()['retry-after'], wallNow()), 'http')
    }
  })
  context.on('requestfailed', request => {
    const reason = request.failure()?.errorText
    if (reason === 'net::ERR_ABORTED') return
    record(request, null, null, /^net::ERR_[A-Z_]{1,48}$/.test(reason ?? '') ? reason : 'network')
  })
  return failures
}

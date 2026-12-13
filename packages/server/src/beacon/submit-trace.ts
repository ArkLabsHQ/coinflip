import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'
import { ArkError } from '@arkade-os/sdk'

const created = channel('undici:request:create')
const headers = channel('undici:request:headers')

type Attempt = {
  origin: string
  path: string
  request?: object
  requests: number
  responses: number
  rayId?: string
  active: boolean
}

type Event = {
  request?: { origin?: string; path?: string; method?: string }
  response?: { statusCode?: number; headers?: unknown }
}

const context = new AsyncLocalStorage<Attempt>()
const bindings = new WeakMap<object, Attempt>()
let active = 0

function headerText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Buffer.isBuffer(value)) return value.toString('latin1')
}

function readRayId(values: unknown): string | undefined {
  if (!Array.isArray(values) || values.length % 2 !== 0) return
  let rayId: string | undefined
  for (let i = 0; i < values.length; i += 2) {
    if (headerText(values[i])?.toLowerCase() !== 'cf-ray') continue
    const raw = headerText(values[i + 1])
    const match = raw?.match(/^([0-9a-f]{16})(?:-[A-Z]{3})?$/)
    if (rayId || !match || match[0] !== raw) return
    rayId = match[1]
  }
  return rayId
}

function onRequest(message: unknown) {
  const attempt = context.getStore()
  if (!attempt?.active) return
  const request = (message as Event | undefined)?.request
  if (request?.method !== 'POST' || request.origin !== attempt.origin || request.path !== attempt.path) return
  if (++attempt.requests !== 1) return
  attempt.request = request
  bindings.set(request, attempt)
}

function onHeaders(message: unknown) {
  const { request, response } = (message as Event | undefined) ?? {}
  if (!request) return
  const attempt = bindings.get(request)
  if (attempt?.active && ++attempt.responses === 1 && response?.statusCode === 400) {
    attempt.rayId = readRayId(response.headers)
  }
}

function submitUrl(operatorUrl: string) {
  try {
    const target = new URL(operatorUrl + '/v1/tx/submit')
    if (['http:', 'https:'].includes(target.protocol) && !target.username && !target.password &&
        !target.search && !target.hash) return target
  } catch { /* Invalid configuration is left to the provider. */ }
}

export async function traceKeeperSubmit<T>(
  operatorUrl: string, send: () => Promise<T>, capture: (rayId: string) => void,
): Promise<T> {
  const target = submitUrl(operatorUrl)
  if (!target) return send()
  const attempt: Attempt = { origin: target.origin, path: target.pathname, requests: 0, responses: 0, active: true }
  if (active++ === 0) {
    created.subscribe(onRequest)
    headers.subscribe(onHeaders)
  }
  try {
    return await context.run(attempt, send)
  } catch (error) {
    if (error instanceof ArkError && error.name === 'INVALID_ARK_PSBT' &&
        attempt.requests === 1 && attempt.responses === 1 && attempt.rayId) {
      try { capture(attempt.rayId) } catch { /* Preserve the provider rejection. */ }
    }
    throw error
  } finally {
    attempt.active = false
    if (attempt.request) bindings.delete(attempt.request)
    if (--active === 0) {
      created.unsubscribe(onRequest)
      headers.unsubscribe(onHeaders)
    }
  }
}

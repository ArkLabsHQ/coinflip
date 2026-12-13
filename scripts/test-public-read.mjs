import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { observePublicReads, readPublicJson } from './public-read.mjs'

const url = 'https://coinflip.example/api/beacon/receipts/order?ignore=private#fragment'
const wallNow = () => Date.UTC(2026, 11, 13, 10)

const run = (outcomes, timeoutMs = 10_000) => {
  const failures = [], waits = [], calls = []
  let now = 0
  const request = readPublicJson(url, {
    timeoutMs, wallNow, now: () => now,
    fetcher: async (target, options) => {
      calls.push({ target, method: options.method, redirect: options.redirect })
      assert(!options.signal.aborted)
      now += 25
      const result = outcomes.shift()
      assert(result, 'unexpected extra request')
      if (result instanceof Error) throw result
      return result
    },
    wait: async delay => { waits.push(delay); now += delay },
    report: failure => failures.push(failure),
  })
  return { request, failures, waits, calls }
}

test('records the first transient read failure before a successful GET retry', async () => {
  const { request, failures, calls, waits } = run([
    new Response('unavailable', { status: 503, headers: { 'Retry-After': new Date(wallNow() + 2000).toUTCString() } }),
    Response.json({ status: 'pending' }),
  ])
  assert.deepEqual(await request, { status: 'pending' })
  assert.deepEqual(calls, Array(2).fill({ target: url, method: 'GET', redirect: 'error' }))
  assert.deepEqual(waits, [2000])
  assert.deepEqual(failures, [{
    source: 'node', origin: 'https://coinflip.example', path: '/api/beacon/receipts/order',
    status: 503, retryAfter: 'Sun, 13 Dec 2026 10:00:02 GMT', elapsedMs: 25,
    attempt: 1, reason: 'http', retryInMs: 2000,
  }])
})

test('honors the budget and keeps permanent statuses terminal', async () => {
  for (const [status, retryAfter, displayed] of [
    [502, '100', '100'], [503, '1234567890123456', 'out-of-range'], [429, '1', '1'], [404, 'private', null],
  ]) {
    const { request, waits, calls, failures } = run([new Response(null, { status, headers: { 'Retry-After': retryAfter } })])
    await assert.rejects(request, new RegExp(String(status)))
    assert.equal(calls.length, 1)
    assert.deepEqual(waits, [])
    assert.equal(failures[0].retryAfter, displayed)
    assert.equal(failures[0].retryInMs, null)
  }
})

test('caps connection and gateway retries, and terminates on JSON errors', async () => {
  const connection = new TypeError('fetch failed', { cause: Object.assign(new Error('socket error'), { code: 'ECONNRESET' }) })
  const { request, calls, waits, failures } = run([
    connection, new Response(null, { status: 504 }), new Response(null, { status: 502 }),
  ])
  await assert.rejects(request, /HTTP 502/)
  assert.equal(calls.length, 3)
  assert.deepEqual(waits, [250, 500])
  assert.deepEqual(failures.map(failure => failure.reason), ['ECONNRESET', 'http', 'http'])
  const body = run([new Response('invalid JSON')])
  await assert.rejects(body.request, /HTTP 200, body/)
  assert.equal(body.calls.length, 1)
})

test('browser traffic records a public failure even when a later read succeeds', () => {
  const context = new EventEmitter()
  const reported = []
  let now = 10
  const failures = observePublicReads(context, {
    track: target => target.origin === 'https://coinflip.example',
    sample: 'mobile', report: record => reported.push(record), now: () => now, wallNow,
  })
  const get = { url: () => url, method: () => 'GET' }
  const post = { ...get, method: () => 'POST' }
  context.emit('request', get)
  context.emit('request', post)
  now += 100
  const response = (request, status) => ({ request: () => request, status: () => status, headers: () => ({ 'retry-after': 'junk' }) })
  context.emit('response', response(post, 502))
  context.emit('response', response(get, 502))
  const next = { ...get }
  context.emit('request', next)
  context.emit('response', response(next, 200))
  assert.deepEqual(failures, [{
    source: 'browser', origin: 'https://coinflip.example', path: '/api/beacon/receipts/order',
    status: 502, retryAfter: null, elapsedMs: 100, sample: 'mobile', reason: 'http',
  }])
  assert.deepEqual(reported, failures)
})

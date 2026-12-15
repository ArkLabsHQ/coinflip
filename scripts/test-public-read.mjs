import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { observePublicReads, readPublicJson } from './public-read.mjs'
import { auditPoolSelection, auditProofHistory, poolAuditRegistry } from './pool-audit-history.mjs'

const url = 'https://coinflip.example/api/beacon/receipts/order?ignore=private#fragment'
const wallNow = () => Date.UTC(2026, 11, 13, 10)

const auditBuild = 'ab'.repeat(32)
const auditInstance = 'cbfc8d0b-a6fe-4670-a741-a53c85666535'

function auditRegistry({ lanes = ['primary', 'east'], complete = true, rejectedBatches = 0, lastRejectedAtMs = 100,
  build = auditBuild, instance = auditInstance, drand, expectedDrand } = {}) {
  const headers = new Headers()
  if (build !== null) headers.set('x-coinflip-build', build)
  if (instance !== null) headers.set('x-coinflip-instance', instance)
  return poolAuditRegistry({ lanes, proofHistory: { complete, rejectedBatches, lastRejectedAtMs, drand } }, headers, expectedDrand)
}

test('requires a ready Direct pool without depending on historical vaults', () => {
  const summary = {
    checkedIdle: ['direct'], coverage: [{ game: 'coin', pools: ['direct'] }],
  }
  const selected = new Set(['direct'])
  const deployment = { defaultPool: 'direct', registeredPools: ['direct'], publicPools: ['direct'] }
  assert.deepEqual(auditPoolSelection(summary, selected, deployment), {
    checkedIdle: ['direct'], coverage: summary.coverage, blockers: [],
  })
  assert.deepEqual(auditPoolSelection(summary, selected).blockers, ['fewer-than-two-independent-checked-vaults'])
  assert.deepEqual(auditPoolSelection(summary, selected, { ...deployment, publicPools: ['direct', 'north'] }).blockers,
    ['unexpected-public-pools'])
  assert.deepEqual(auditPoolSelection(summary, selected, { ...deployment, registeredPools: ['primary', 'direct'] }).blockers,
    ['unexpected-public-pools'])
  assert.deepEqual(auditPoolSelection(summary, new Set(['primary']), deployment).blockers,
    ['default-pool-not-ready', 'missing-game-coverage'])
})

test('requires both pinned pools and uses their combined game coverage', () => {
  const expectedPools = ['paired', 'elastic']
  const deployment = { defaultPool: 'paired', expectedPools, registeredPools: expectedPools, publicPools: expectedPools }
  const summary = { checkedIdle: expectedPools, coverage: [{ game: 'lottery', pools: ['paired'] }, { game: 'coin', pools: expectedPools }] }
  const selected = new Set(expectedPools)
  assert.deepEqual(auditPoolSelection(summary, selected, deployment).blockers, [])
  assert.deepEqual(auditPoolSelection(summary, selected, { ...deployment, registeredPools: ['paired', 'paired'] }).blockers,
    ['unexpected-public-pools'])
  assert.deepEqual(auditPoolSelection(summary, selected, { ...deployment, publicPools: [...expectedPools, 'unapproved'] }).blockers,
    ['unexpected-public-pools'])
  assert.deepEqual(auditPoolSelection({ ...summary, checkedIdle: ['paired'] }, selected, deployment).blockers, ['elastic-pool-not-ready'])
})

test('accepts a stable single-pool proof registry', () => {
  const registry = auditRegistry({ lanes: ['direct'], drand: 'evmnet', expectedDrand: 'evmnet' })
  assert.deepEqual(registry.lanes, ['direct'])
  assert.deepEqual(auditProofHistory(registry, registry, 101).blockers, [])
  assert.equal(auditRegistry({ lanes: [] }).lanes, null)
})

test('requires a completed history and a single application instance around the index reads', () => {
  const first = auditRegistry()
  for (const final of [
    undefined, auditRegistry({ complete: false }), auditRegistry({ rejectedBatches: -1 }),
    auditRegistry({ rejectedBatches: 1, lastRejectedAtMs: 0 }),
    auditRegistry({ lanes: ['primary', 'east', 'west'] }), auditRegistry({ lanes: ['primary', 'primary'] }),
    auditRegistry({ instance: '7673d528-eeb8-430e-bf6c-e3a541846c62' }),
    auditRegistry({ instance: 'not-an-instance' }), auditRegistry({ instance: null }),
    auditRegistry({ build: 'cd'.repeat(32) }), auditRegistry({ build: auditBuild.toUpperCase() }),
    auditRegistry({ build: null }),
  ]) {
    const report = auditProofHistory(first, final, 101)
    assert(report.blockers.includes('operator-history-unconfirmed'))
    assert.equal(report.proofHistoryObservations.final, final ?? null)
  }
  assert.deepEqual(auditProofHistory(auditRegistry({ complete: false }), first, 101).blockers, ['operator-history-unconfirmed'])
  assert.deepEqual(auditProofHistory(first, first, 101).blockers, [])
})

test('retains the preceding cutoff and active rejection when the final registry moves backward', () => {
  const first = auditRegistry({ lastRejectedAtMs: 200, rejectedBatches: 1 })
  const final = auditRegistry({ lastRejectedAtMs: 100 })
  const report = auditProofHistory(first, final, 150)
  assert.deepEqual(report.blockers, ['operator-history-unconfirmed', 'check-predates-rejection'])
  assert.equal(report.rejected, true)
  assert.deepEqual(report.proofHistory, final.proofHistory)
  assert.deepEqual(report.proofHistoryObservations, { initial: first, final })
  assert(auditProofHistory(first, auditRegistry({ lastRejectedAtMs: 201 }), 202).blockers.includes('operator-history-unconfirmed'))
  assert(auditProofHistory(auditRegistry({ lastRejectedAtMs: 200 }), final, 201).blockers.includes('operator-history-unconfirmed'))
})

test('keeps an active refusal during consistent retries and requires a check newer than the latest cutoff', () => {
  const first = auditRegistry({ rejectedBatches: 1 })
  const final = auditRegistry({ rejectedBatches: 1, lastRejectedAtMs: 110 })
  const report = auditProofHistory(first, final)
  assert.equal(report.rejected, true)
  assert.deepEqual(report.blockers, [])
  assert.deepEqual(auditProofHistory(first, final, 110).blockers, ['check-predates-rejection'])
  assert.equal(auditProofHistory(first, final, 111).rejected, true)
  const clean = auditRegistry({ lastRejectedAtMs: 110 })
  assert.deepEqual(auditProofHistory(clean, clean, 110).blockers, ['check-predates-rejection'])
  assert.equal(auditProofHistory(clean, clean, 111).rejected, false)
})

test('requires a chain-scoped history instead of mixing Quicknet and EVMNET cutoffs', () => {
  const evmnet = auditRegistry({ drand: 'evmnet', expectedDrand: 'evmnet' })
  assert.equal(evmnet.proofHistory.drand, 'evmnet')
  const quicknet = auditRegistry({ drand: 'quicknet', expectedDrand: 'quicknet', rejectedBatches: 1, lastRejectedAtMs: 200 })
  assert.deepEqual(auditProofHistory(evmnet, evmnet, 101).blockers, [])
  const mismatched = auditProofHistory(evmnet, quicknet, 101)
  assert.deepEqual(mismatched.blockers, ['operator-history-unconfirmed'])
  assert.equal(mismatched.rejected, false)
  assert.equal(auditRegistry({ drand: 'quicknet', expectedDrand: 'evmnet' }).proofHistory, null)
  assert.equal(auditRegistry({ expectedDrand: 'evmnet' }).proofHistory, null)
})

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

import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { asset } from '@arkade-os/sdk'
import { QUICKNET, QUICKNET_RELAYS, timeOfRound } from '@arkade-os/spellbook/quicknet-clock'
import { encodeTicket } from 'arkade-coinflip/beacon-receipt'
import { POOL_RESERVE_SATS } from 'arkade-coinflip/dist/pool-protocol.js'
import { checkProject, stack } from './beacon-regtest.mjs'

const port = Number(process.env.COINFLIP_BEACON_PORT || 49113)
assert(Number.isInteger(port) && port > 1023 && port < 65536, 'Set COINFLIP_BEACON_PORT to the local regtest app port')
const app = 'http://127.0.0.1:' + port
const statePath = '/api/beacon'
const activityPath = statePath + '/activity'
const entry = /^\/(?:src\/main\.ts|assets\/index-[\w-]+\.js)$/
const timeout = 15_000

async function json(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeout) })
  assert(response.ok, 'Expected a local regtest response from ' + url)
  return response.json()
}
checkProject()
const { network, operatorUrl } = await json(app + '/api/network')
assert.equal(network, 'regtest')
assert.equal(operatorUrl, stack.ark)
const state = await json(app + statePath)
assert.equal(state.descriptor?.network, 'regtest')
assert.equal(state.descriptor?.operatorUrl, stack.ark)
assert.equal(state.descriptor?.beacon?.games, 2)
assert(state.snapshot, 'Open the isolated regtest vault first')

const order = state.recent?.find(receipt => /^[a-f0-9]{64}$/.test(receipt.orderTxid))?.orderTxid
assert(order, 'An existing settled regtest wager is required for the receipt check')
const receiptPath = statePath + '/receipts/' + order
const settlement = await json(app + receiptPath)
assert.equal(settlement.status, 'settled')
assert.equal(settlement.receipt?.orderTxid, order)

const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH }
  : { channel: 'chrome' })

async function check(path, expected, ready, { holdActivity = false } = {}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, locale: 'en-US', reducedMotion: 'reduce', serviceWorkers: 'block',
  })
  const releaseEntry = Promise.withResolvers()
  const releaseActivity = Promise.withResolvers()
  const publicReadsStarted = Promise.withResolvers()
  if (!expected.length) publicReadsStarted.resolve()
  const requests = []
  const errors = []
  const writes = []
  try {
    await context.route('**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.hostname === 'plausible.io') return route.abort()
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
        writes.push(request.method() + ' ' + url.pathname)
        return route.abort()
      }
      if (url.origin === app) {
        if (url.pathname.startsWith(statePath)) {
          requests.push(url.pathname)
          if (expected.every(apiPath => requests.includes(apiPath))) publicReadsStarted.resolve()
        }
        if (entry.test(url.pathname)) await releaseEntry.promise
        if (holdActivity && url.pathname === activityPath) await releaseActivity.promise
      }
      await route.continue()
    })

    const page = await context.newPage()
    page.on('pageerror', error => errors.push(error.message))
    const entryRequest = page.waitForRequest(request => {
      const url = new URL(request.url())
      return url.origin === app && entry.test(url.pathname)
    }, { timeout })
    const responses = expected.map(apiPath => page.waitForResponse(response => response.url() === app + apiPath, { timeout }))
    const startup = Promise.all([page.goto(app + path, { waitUntil: 'commit', timeout }), entryRequest, publicReadsStarted.promise])
      .then(async () => {
        assert.deepEqual(requests.toSorted(), expected.toSorted(), 'Requests before app startup for ' + path)
        releaseEntry.resolve()
        if (holdActivity) {
          const equity = page.locator('.casino-pool-hero')
          await equity.getByRole('heading', { name: 'Pool equity', exact: true }).waitFor({ timeout })
          const nav = new Intl.NumberFormat('en-US').format(BigInt(state.snapshot.navSats))
          assert.equal((await equity.locator('p').textContent()).trim(), nav + ' sats')
          await page.getByText('Reading pool history…', { exact: true }).waitFor({ timeout })
          assert.equal(await ready(page).count(), 0, 'Pool history appeared before its response was released')
          releaseActivity.resolve()
        }
      })
    const [, ...completed] = await Promise.all([startup, ...responses])
    for (const response of completed) assert(response.ok(), 'Public GET failed for ' + path)
    await ready(page).waitFor({ timeout })
    assert.deepEqual(requests.toSorted(), expected.toSorted(), 'Initial requests after app startup for ' + path)
    assert.deepEqual(errors, [], 'Browser errors for ' + path)
    assert.deepEqual(writes, [], 'Unexpected writes for ' + path)
    console.log('Verified guest startup requests for ' + path + (holdActivity ? ' with equity shown before pool history' : ''))
  } finally {
    releaseEntry.resolve()
    releaseActivity.resolve()
    await context.close()
  }
}

async function checkPoolDrawProof(valid) {
  const round = 34757129
  const drawAt = timeOfRound(round)
  const signature = 'ac48459506b9f66fc959d1fe70d2d07cc9e692e6788bd48610fc47513239d7ed28e8c394129efd2ef35535773c068d3c'
  const stake = 500
  const script = Uint8Array.of(0x51, 32, ...new Uint8Array(32).fill(1))
  const ticket = encodeTicket(script, stake, 'heads', drawAt + 30, new Uint8Array(16))
  const funded = {
    ...state,
    status: 'delayed',
    settlementIssue: 'unsupported-proof',
    recent: [],
    snapshot: {
      ...state.snapshot,
      phase: 'funded',
      valueSats: String(BigInt(state.snapshot.navSats) + POOL_RESERVE_SATS + BigInt(stake)),
      batch: { round, ticketsHex: Buffer.from(ticket).toString('hex') },
    },
    drawProof: {
      version: 1,
      chainHash: QUICKNET.chainHash,
      round,
      // Negate the compressed BLS point without changing the signature length.
      signature: valid ? signature : '8c' + signature.slice(2),
    },
  }
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, locale: 'en-US', serviceWorkers: 'block',
  })
  const relayReads = []
  const workers = []
  const writes = []
  const errors = []
  try {
    await context.route('**/*', route => {
      const request = route.request()
      const url = new URL(request.url())
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
        writes.push(request.method() + ' ' + url.pathname)
        return route.abort()
      }
      if (url.origin !== app) {
        if (request.method() === 'GET' && QUICKNET_RELAYS.includes(url.origin)) relayReads.push(url.pathname)
        return route.abort()
      }
      if (url.pathname === statePath) return route.fulfill({ json: funded })
      if (url.pathname === '/api/lanes') return route.fulfill({ json: { lanes: ['primary'] } })
      if (url.pathname === statePath + '/activity') return route.fulfill({ status: 503 })
      return route.continue()
    })
    const page = await context.newPage()
    page.on('worker', worker => workers.push(new URL(worker.url()).pathname))
    page.on('pageerror', error => errors.push(error.message))
    await page.clock.setFixedTime(new Date((drawAt + 20) * 1000))
    await page.goto(app + '/pool', { waitUntil: 'domcontentloaded', timeout })
    const proof = page.locator('.batch-proof[data-round="' + round + '"]')
    const verified = proof.getByText('Quicknet proof verified', { exact: true })
    if (valid) {
      await verified.waitFor({ timeout })
      assert.deepEqual(relayReads, [], 'Valid proof still contacted Quicknet relays')
    } else {
      await proof.getByRole('button', { name: 'Retry proof', exact: true }).waitFor({ timeout })
      assert.equal(await verified.count(), 0, 'Tampered proof was accepted')
      assert(relayReads.length > 0, 'Tampered proof did not try the Quicknet relays')
      assert(relayReads.every(path => path === '/' + QUICKNET.chainHash + '/public/' + round),
        'Fallback requested a different draw')
    }
    assert(workers.some(path => /\/wagerProof\.worker[-.]/.test(path)), 'No real proof worker started')
    assert.deepEqual(errors, [], 'Browser errors during proof verification')
    assert.deepEqual(writes, [], 'Unexpected writes during proof verification')
    console.log(valid ? 'Verified pool draw proof without relay reads' : 'Rejected tampered pool draw proof with relays offline')
  } finally {
    await context.close()
  }
}

async function checkPoolHistory() {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, locale: 'en-US', reducedMotion: 'reduce', serviceWorkers: 'block',
  })
  const operator = new URL(stack.ark).origin
  const writes = []
  const errors = []
  let workers = 0
  let reads
  let omitTransaction = false
  try {
    await context.route('**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
        writes.push(request.method() + ' ' + url.pathname)
        return route.abort()
      }
      if (url.origin !== app && url.origin !== operator) return route.abort()
      if (reads && url.origin === operator && request.method() === 'GET') {
        if (url.pathname === '/v1/info') reads.info++
        if (url.pathname === '/v1/indexer/vtxos') reads.vtxos++
        if (url.pathname === '/v1/indexer/virtualTxs') {
          reads.transactions.push(url.searchParams.getAll('txids'))
          if (omitTransaction) {
            const response = await route.fetch()
            const body = await response.json()
            return route.fulfill({ response, json: { ...body, txs: body.txs.slice(1) } })
          }
        }
      }
      return route.continue()
    })
    const page = await context.newPage()
    page.on('worker', worker => {
      if (/\/poolCheck\.worker[-.]/.test(new URL(worker.url()).pathname)) workers++
    })
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(app + '/pool', { waitUntil: 'domcontentloaded', timeout })
    const panel = page.locator('.pool-index-check')
    const watch = page.locator('.casino-pool-overview .vault-renewal[data-watch="registered"]')
    await watch.waitFor({ timeout })
    assert.equal(await watch.getAttribute('data-txid'), state.snapshot.outpoint.txid)
    assert.match(await watch.locator('.watch-status').textContent(), /Last successful registration check at .* UTC/)
    async function verify(status, expectedWorkers) {
      reads = { info: 0, vtxos: 0, transactions: [] }
      await panel.getByRole('button', { name: /^(Check with Arkade|Check again)$/ }).click({ timeout })
      await page.locator('.pool-index-check[data-index-status="' + status + '"]').waitFor({ timeout })
      assert.equal(workers, expectedWorkers, 'Unexpected number of pool verification workers')
      assert.equal(reads.info, 1, 'Expected fresh operator policy')
      assert(reads.vtxos >= 1, 'Expected fresh vault outputs')
      return reads.transactions
    }

    const genesis = Buffer.from(asset.AssetId.fromString(state.descriptor.controlAssetId).txid).toString('hex')
    const cold = await verify('verified', 1)
    const warm = await verify('verified', 1)
    assert(warm.length < cold.length, 'Warm verification fetched full history again')
    assert.deepEqual(warm, [[genesis, state.descriptor.bootstrapTxid]])
    omitTransaction = true
    assert.deepEqual(await verify('unavailable', 1), warm)
    omitTransaction = false
    const sorted = calls => calls.map(ids => ids.join(',')).toSorted()
    assert.deepEqual(sorted(await verify('verified', 2)), sorted(cold))
    assert.deepEqual(errors, [], 'Browser errors during pool history verification')
    assert.deepEqual(writes, [], 'Unexpected writes during pool history verification')
    console.log('Verified fresh pool reads, worker reuse and recovery after a missing transaction')
  } finally {
    await context.close()
  }
}

try {
  await check('/', [statePath], page => page.getByRole('heading', { name: 'Triple Spin', exact: true }))
  await check('/pool', [statePath, activityPath], page => page.locator('.pool-performance .performance-result'), { holdActivity: true })
  await check('/#receipt/' + order, [statePath, receiptPath],
    page => page.locator('.casino-lookup').getByRole('button', { name: 'View receipt', exact: true }))
  await check('/how-it-works', [], page => page.getByRole('heading', { name: 'How it works', exact: true }))
  await checkPoolHistory()
  await checkPoolDrawProof(true)
  await checkPoolDrawProof(false)
} finally {
  await browser.close()
}

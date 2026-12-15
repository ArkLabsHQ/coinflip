import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { asset } from '@arkade-os/sdk'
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

assert.equal(state.descriptor.beacon.elasticDirect, 1)
assert.equal(state.games.length, 4)
const heads = [state.snapshot, ...state.games.map(game => game.snapshot)]
const equitySats = heads.reduce((sum, head) => sum + BigInt(head.navSats), 0n)
const played = state.games.find(game => game.recent?.length)
const order = played?.recent[0].orderTxid
assert(order, 'An existing settled regtest wager is required for the receipt check')
const receiptPath = statePath + '/receipts/' + order
const settlement = await json(app + receiptPath)
assert.equal(settlement.status, 'settled')
assert.equal(settlement.receipt?.orderTxid, order)
assert.equal(settlement.receipt.drand, 'evmnet')
assert.equal(settlement.receiptVault.controlAssetId, played.descriptor.controlAssetId)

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
          const nav = new Intl.NumberFormat('en-US').format(equitySats)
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

async function checkPoolHistory() {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, locale: 'en-US', reducedMotion: 'reduce', serviceWorkers: 'block',
  })
  const operator = new URL(stack.ark).origin
  const writes = []
  const errors = []
  let workers = 0
  let omitHead = false
  let reads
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
        if (url.pathname === '/v1/indexer/vtxos') {
          reads.vtxos.push(url.searchParams.getAll('outpoints'))
          if (omitHead) {
            const response = await route.fetch()
            const body = await response.json()
            return route.fulfill({ response, json: { ...body, vtxos: body.vtxos.slice(1) } })
          }
        }
        if (url.pathname === '/v1/indexer/virtualTxs') {
          reads.transactions.push(url.searchParams.getAll('txids'))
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
    await page.locator('.schedules > summary').click({ timeout })
    const watches = page.locator('.schedules .vault-renewal')
    for (const [i, { outpoint }] of heads.entries()) {
      const watch = watches.nth(i)
      await watch.locator('summary').click({ timeout })
      assert.equal(await watch.locator('code').textContent(), outpoint.txid + ':' + outpoint.vout)
      assert.equal(await watch.getAttribute('data-watch'), 'registered')
      assert.match(await watch.locator('.watch-status').textContent(), /Last successful registration check at .* UTC/)
    }
    async function verify(status, expectedWorkers) {
      reads = { info: 0, vtxos: [], transactions: [] }
      await panel.getByRole('button', { name: /^(Check with Arkade|Check again)$/ }).click({ timeout })
      await page.locator('.pool-index-check[data-index-status="' + status + '"]').waitFor({ timeout })
      assert.equal(workers, expectedWorkers, 'Unexpected number of pool verification workers')
      assert.equal(reads.info, 1, 'Expected fresh operator policy')
      assert(reads.vtxos.length >= 1, 'Expected fresh vault outputs')
      return reads.transactions
    }

    const genesis = Buffer.from(asset.AssetId.fromString(state.descriptor.controlAssetId).txid).toString('hex')
    const cold = await verify('verified', 1)
    const warm = await verify('verified', 1)
    assert.deepEqual(cold[0].toSorted(), [genesis, state.descriptor.bootstrapTxid].toSorted())
    assert(cold.length > 1, 'Expected a full transaction replay')
    assert.deepEqual(warm, [], 'Warm verification fetched full history again')
    assert.deepEqual(reads.vtxos, [heads.map(({ outpoint }) => outpoint.txid + ':' + outpoint.vout)])
    omitHead = true
    assert.deepEqual(await verify('changed', 1), [])
    omitHead = false
    assert((await verify('verified', 2)).length > 1, 'Expected fresh verification after a missing head')
    assert.deepEqual(errors, [], 'Browser errors during pool history verification')
    assert.deepEqual(writes, [], 'Unexpected writes during pool history verification')
    console.log('Verified five renewal watches, worker reuse and recovery after a missing vault head')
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
} finally {
  await browser.close()
}

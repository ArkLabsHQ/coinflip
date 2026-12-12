import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { checkProject, stack } from './beacon-regtest.mjs'

const port = Number(process.env.COINFLIP_BEACON_PORT || 49113)
assert(Number.isInteger(port) && port > 1023 && port < 65536, 'Set COINFLIP_BEACON_PORT to the local regtest app port')
const app = 'http://127.0.0.1:' + port
const statePath = '/api/beacon'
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

async function check(path, expected, ready) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, locale: 'en-US', reducedMotion: 'reduce', serviceWorkers: 'block',
  })
  const release = Promise.withResolvers()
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
      if (url.origin === app && url.pathname.startsWith(statePath)) requests.push(url.pathname)
      if (url.origin === app && entry.test(url.pathname)) {
        await release.promise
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
    const [,, ...completed] = await Promise.all([
      page.goto(app + path, { waitUntil: 'commit', timeout }),
      entryRequest,
      ...responses,
    ])
    for (const response of completed) assert(response.ok(), 'Public GET failed before app startup for ' + path)
    assert.deepEqual(requests.toSorted(), expected.toSorted(), 'Requests before app startup for ' + path)
    release.resolve()
    await ready(page).waitFor({ timeout })
    assert.deepEqual(requests.toSorted(), expected.toSorted(), 'Initial requests after app startup for ' + path)
    assert.deepEqual(errors, [], 'Browser errors for ' + path)
    assert.deepEqual(writes, [], 'Unexpected writes for ' + path)
    console.log('Verified guest startup requests for ' + path)
  } finally {
    release.resolve()
    await context.close()
  }
}

try {
  await check('/', [statePath], page => page.getByRole('heading', { name: 'Triple Spin', exact: true }))
  await check('/pool', [statePath, statePath + '/activity'], page => page.locator('.pool-performance .performance-result'))
  await check('/#receipt/' + order, [statePath, receiptPath],
    page => page.locator('.casino-lookup').getByRole('button', { name: 'View receipt', exact: true }))
  await check('/how-it-works', [], page => page.getByRole('heading', { name: 'How it works', exact: true }))
} finally {
  await browser.close()
}

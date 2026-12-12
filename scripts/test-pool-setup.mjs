import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

// Intercept every request, including the testnet faucet. No credentials or network access required.
const dashboard = await readFile(new URL('../packages/server/src/admin/dashboard.html', import.meta.url), 'utf8')
const origin = 'https://console.invalid'
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'en-US' })
  page.setDefaultTimeout(5000)
  const calls = []
  const errors = []
  const wallet = { network: 'regtest', address: 'operator-test-address', balance: { available: 0, boarding: { total: 0 } } }
  const state = { status: 'unconfigured' }
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const request = route.request()
    if (request.url() === origin + '/') return route.fulfill({ contentType: 'text/html', body: dashboard })
    if (request.method() === 'GET' && request.url() === origin + '/api/wallet') return route.fulfill({ json: wallet })
    if (request.method() === 'GET' && request.url() === origin + '/api/admin/beacon') return route.fulfill({ json: state })
    if (request.method() === 'POST' && request.url() === 'https://faucet.mutinynet.arkade.sh/faucet') {
      calls.push(request.postDataJSON())
      return route.abort('timedout')
    }
    errors.push(request.url())
    return route.abort()
  })
  const faucet = page.locator('#faucet')
  const review = page.locator('#review')
  const refresh = async () => {
    await page.goto(origin)
    await page.locator('#setup').waitFor()
    await page.locator('#equity').fill('200000')
  }
  await refresh()
  assert.equal(await faucet.isVisible(), false)
  assert.equal(await review.isEnabled(), false)
  wallet.network = 'mutinynet'
  wallet.balance.boarding.total = 200660
  await refresh()
  assert.equal(await faucet.isVisible(), false)
  wallet.balance.boarding.total = 0
  wallet.balance.available = 10000
  await refresh()
  assert.match(await faucet.innerText(), /190,660 sats/)
  await page.locator('#equity').fill('100000')
  assert.match(await page.locator('#capacity').innerText(), /155,900/)
  await page.locator('#equity').fill('200000')
  assert.equal(await page.locator('#capacity').innerText(), '')
  await faucet.click()
  await page.getByText(/Faucet request unconfirmed/).waitFor()
  await refresh()
  assert.equal(await faucet.isEnabled(), false, 'An ambiguous faucet response must survive a refresh')
  assert.deepEqual(calls, [{ address: wallet.address, amount: 190660 }])
  wallet.balance.available = 200660
  await refresh()
  assert.equal(await faucet.isVisible(), false)
  await review.click()
  assert.match(await page.getByRole('dialog').innerText(), /200,000 sats in equity/)
  await page.getByRole('button', { name: 'Go back' }).click()
  state.status = 'initializing'
  wallet.balance.available = 0
  await refresh()
  assert.equal(await faucet.isVisible(), false)
  assert.equal(await review.isEnabled(), true, 'An interrupted setup may already have spent its initial input')
  const refreshStatus = async () => {
    const received = page.waitForResponse(origin + '/api/admin/beacon')
    await page.locator('#refresh').click()
    await received
    await page.getByRole('button', { name: 'Refresh status', exact: true }).waitFor()
  }
  state.status = 'delayed'
  state.snapshot = {
    phase: 'funded', navSats: '200000', supply: '200000000000',
    batch: { round: 34757129 }, recoveryReason: 'The vault head is still indexed.',
  }
  state.settlementIssue = 'unsupported-proof'
  await refreshStatus()
  const issue = page.locator('#settlement-issue')
  assert.equal(await issue.innerText(), 'Round 34,757,129 is pending. The operator rejected the Quicknet signature scheme.')
  assert.equal(await page.locator('#vault-status').innerText(), 'Settlement delayed')
  assert.equal(await page.locator('#vault-detail').innerText(), state.snapshot.recoveryReason)
  state.settlementIssue = 'proof-unavailable'
  await refreshStatus()
  assert.equal(await issue.innerText(), 'Round 34,757,129 is pending. No relay supplied a verified Quicknet proof yet.')
  state.snapshot.phase = 'idle'
  await refreshStatus()
  assert.equal(await issue.innerText(), '')
  assert.deepEqual(errors, [])
  console.log('Verified operator funding, fee review, resume and settlement notices with intercepted requests.')
} finally {
  await browser.close()
}

import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { EVMNET, EVMNET_RELAYS, timeOfRound, fetchRound } from '@arkade-os/spellbook/evmnet'
import { chromium } from 'playwright-core'

const games = [
  ['Slots', 'Spin reels'],
  ['Dice', 'Roll dice'],
  ['Wheel', 'Spin wheel'],
  ['Rocket', 'Launch rocket'],
  ['Lottery', 'Draw a ball'],
  ['Coinflip', 'Flip practice coin'],
]

function button(page, name) {
  return page.getByRole('button', { name, exact: true })
}

export function isEvmnetProofRequest(url) {
  const prefix = '/' + EVMNET.chainHash + '/public/'
  return EVMNET_RELAYS.includes(url.origin) &&
    url.pathname.startsWith(prefix) && /^[1-9]\d*$/.test(url.pathname.slice(prefix.length))
}

async function startPracticeDraw(page, action) {
  const requestedAt = Date.now()
  await button(page, action).click()
  const pending = page.locator('[data-practice-round]')
  await pending.waitFor({ timeout: 5_000 })
  const round = Number(await pending.getAttribute('data-practice-round'))
  assert(Number.isSafeInteger(round) && round > 0, 'Practice should select an evmnet round')
  assert(timeOfRound(round) * 1000 > requestedAt, 'Practice should select an unpublished evmnet round')
  assert.equal(await page.locator('[data-practice-verified]').count(), 0, 'Proof appeared before verification')
  assert.equal(await page.locator('.arcade-stage.is-settled').count(), 0, 'Outcome appeared before verification')
  return round
}

export async function playVerifiedPractice(page, action) {
  const round = await startPracticeDraw(page, action)
  const proof = page.locator('a[data-practice-verified="' + round + '"]')
  await proof.waitFor({ timeout: 20_000 })
  const url = new URL(await proof.getAttribute('href'))
  assert(isEvmnetProofRequest(url) && url.pathname.endsWith('/' + round), 'Expected the pinned chain and selected round')
  await page.locator('.casino-result strong + span').waitFor({ timeout: 5_000 })
  assert.equal(await page.locator('[data-practice-round]').count(), 0, 'Verified Practice remained pending')
  return round
}

async function checkFailedProof(page) {
  await button(page, 'Dice').click()
  // Supply an invalid signature and a plausible randomness value on every relay.
  const invalid = route => route.fulfill({
    headers: { 'Access-Control-Allow-Origin': '*' },
    json: { round: Number(route.request().url().split('/').at(-1)), signature: '00'.repeat(64), randomness: 'ab'.repeat(32) },
  })
  await page.route(isEvmnetProofRequest, invalid)
  const round = await startPracticeDraw(page, 'Roll dice')
  await button(page, 'Retry same draw').waitFor({ timeout: 16_000 })
  assert.equal(await page.locator('[data-practice-verified], .casino-result strong + span').count(), 0)
  await page.unroute(isEvmnetProofRequest, invalid)
  await button(page, 'Retry same draw').click()
  await page.locator('a[data-practice-verified="' + round + '"]').waitFor({ timeout: 16_000 })
  const { signature } = await fetchRound(round, { timeoutMs: 6000, retryNotFound: true })
  const digest = createHash('sha256').update(Buffer.from(signature, 'hex')).digest()
  assert.equal(await page.locator('.casino-result strong').textContent(), 'Rolled ' + (digest[0] % 64 + 1))
}

async function practice(browser, app, width) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, locale: 'en-US', reducedMotion: 'no-preference' })
  const errors = []
  const writes = []
  const requestedRounds = new Set()
  page.on('pageerror', error => errors.push(error.message))
  let beaconRequests = 0

  await page.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    const proofRequest = isEvmnetProofRequest(url)
    if (url.origin !== app && !proofRequest) return route.abort()
    if (request.method() !== 'GET') {
      writes.push(request.method())
      return route.abort()
    }
    if (proofRequest) requestedRounds.add(Number(url.pathname.split('/').at(-1)))
    if (url.pathname === '/api/beacon' || url.pathname.startsWith('/api/beacon/')) {
      // Hold the request open. The game must work before the server replies.
      beaconRequests += 1
      return
    }
    return route.continue()
  })

  try {
    await page.goto(app, { waitUntil: 'domcontentloaded' })
    await page.getByRole('heading', { name: 'Triple Spin', exact: true }).waitFor({ timeout: 5_000 })
    assert.equal(await button(page, 'Practice').getAttribute('aria-pressed'), 'true')

    await button(page, 'Rocket').click()
    await startPracticeDraw(page, 'Launch rocket')
    await button(page, 'Slots').click()
    assert.equal(await page.locator('[data-practice-round], .arcade-stage.is-drawing').count(), 0, 'Navigation must interrupt practice')
    let net = 0, rounds = 0
    for (const [game, action] of games) {
      await button(page, game).click()
      requestedRounds.clear()
      const round = await playVerifiedPractice(page, action)
      assert(requestedRounds.has(round), game + ' never requested its evmnet proof')
      const verdict = await page.locator('.casino-result .verdict').innerText()
      const delta = /^You (won|lost) ([\d,]+) practice sats$/.exec(verdict)
      assert(delta, game + ' should state the outcome and practice amount')
      net += Number(delta[2].replaceAll(',', '')) * (delta[1] === 'won' ? 1 : -1)
      const sign = net < 0 ? '−' : net > 0 ? '+' : ''
      assert.equal(await page.locator('.session-bar b').first().innerText(), sign + Math.abs(net).toLocaleString('en-US') + ' sats')
      assert((await page.locator('.session-bar').innerText()).includes(++rounds + ' round'))
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        game + ' overflows at ' + width + ' px',
      )
    }
    await checkFailedProof(page)
    assert(beaconRequests > 0, 'Expected a stalled beacon request')
    assert.deepEqual(errors, [], 'Browser errors during practice')
    assert.deepEqual(writes, [], 'Practice attempted a write')
    console.log(width + ' px passed all six evmnet draws, invalid signature and same-round recovery with the table API held open.')
  } finally {
    await page.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.COINFLIP_BEACON_PORT || 49113)
  assert(Number.isInteger(port) && port > 0 && port < 65536)
  const app = 'http://127.0.0.1:' + port
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
  try {
    for (const width of [1440, 390]) await practice(browser, app, width)
  } finally {
    await browser.close()
  }
}

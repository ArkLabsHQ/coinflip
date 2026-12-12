import assert from 'node:assert/strict'
import { verifyFlipReceipt } from 'arkade-coinflip/beacon-vault'
import { chromium } from 'playwright-core'

function loopback(value) {
  const port = Number(value)
  assert(Number.isInteger(port) && port > 0 && port < 65536, 'Expected a local port number')
  return 'http://127.0.0.1:' + port
}
const port = process.env.COINFLIP_BEACON_PORT || '49113'
const app = loopback(port)
const source = loopback(process.env.COINFLIP_RECEIPT_SOURCE_PORT || port)
const feed = '.casino-receipts details'
const arcade = [
  ['Slots', 'Spin reels'],
  ['Dice', 'Roll dice'],
  ['Wheel', 'Spin wheel'],
  ['Rocket', 'Launch rocket'],
  ['Lottery', 'Draw a ball'],
  ['Coinflip', 'Flip practice coin'],
]

async function localApi(origin, path) {
  const response = await fetch(origin + '/api/' + path, { redirect: 'error', signal: AbortSignal.timeout(5_000) })
  assert.equal(response.status, 200, 'Expected a running local preview at ' + origin)
  return response.json()
}

function fixture(state) {
  const edgeBps = state.descriptor?.minHouseEdgeBps
  const originals = state.recent?.filter(item => item.edgeBps === edgeBps && verifyFlipReceipt(item)) ?? []
  assert(originals.length >= 8, 'Run the funded Arcade smoke to populate at least eight receipts in the local preview')
  const loser = originals.find(item => item.payoutSats === 0)
  assert(loser, 'The fixture needs one losing wager')
  const [goodA, goodB, payout, draw, signature, randomness, slot] = originals.filter(item => item !== loser)
  const change = hex => (hex[0] === '0' ? '1' : '0') + hex.slice(1)
  const incorrect = [
    { ...payout, payoutSats: payout.payoutSats + 1 },
    { ...draw, roll: draw.roll ^ 1 },
    { ...signature, signature: change(signature.signature) },
    { ...randomness, randomness: change(randomness.randomness) },
    { ...slot, slot: 6 },
  ]
  const wrongVaultEdge = { ...loser, edgeBps: edgeBps === 0 ? 1 : edgeBps - 1 }
  assert(incorrect.every(item => !verifyFlipReceipt(item)), 'Corrupted draw fixture must fail the receipt verifier')
  assert(verifyFlipReceipt(wrongVaultEdge), 'Losing receipt should still verify mathematically with a different edge')
  return {
    response: { ...state, recent: [incorrect[0], goodA, ...incorrect.slice(1), wrongVaultEdge, goodB, goodA] },
    expected: [goodA.orderTxid, goodB.orderTxid],
  }
}

async function launchPractice(page, game, action) {
  const button = name => page.getByRole('button', { name, exact: true })
  await button(game).click()
  await button(action).evaluate(element => {
    window.practiceProbe = null
    element.addEventListener('click', () => {
      const start = performance.now()
      requestAnimationFrame(() => {
        window.practiceProbe = {
          ready: document.querySelector('.arcade-stage').classList.contains('is-drawing'),
          frame: performance.now() - start,
        }
      })
    }, { capture: true, once: true })
  })
  await button(action).click()
  await page.waitForFunction(() => window.practiceProbe !== null, null, { timeout: 2_500 })
  const { ready, frame } = await page.evaluate(() => window.practiceProbe)
  assert(ready, game + ' never entered its drawing state')
  assert(frame < 250, game + ' missed first feedback at ' + Math.round(frame) + ' ms')
  await page.locator('.casino-result strong + span').waitFor({ timeout: 1_500 })
  return frame
}

async function verifyFeed(browser, fixture, width) {
  const context = await browser.newContext({
    viewport: { width, height: 900 }, locale: 'en-US', isMobile: width === 390, hasTouch: width === 390,
  })
  const page = await context.newPage()
  const release = Promise.withResolvers()
  const workerRequested = Promise.withResolvers()
  let gateTimeout
  const errors = []
  const writes = []
  page.on('pageerror', error => errors.push(error.name))

  await page.addInitScript(({ expected, feed }) => {
    const allowed = new Set(expected)
    window.feedProbe = { released: false, early: false, invalid: false }
    new MutationObserver(records => {
      const rows = new Set(document.querySelectorAll(feed))
      for (const { addedNodes } of records) {
        for (const node of addedNodes) {
          if (!(node instanceof Element)) continue
          if (node.matches(feed)) rows.add(node)
          for (const row of node.querySelectorAll(feed)) rows.add(row)
        }
      }
      for (const row of rows) {
        const field = [...row.querySelectorAll('dt')].find(item => item.textContent.trim() === 'Wager transaction')
        const id = field?.nextElementSibling?.querySelector('code')?.textContent
        if (!window.feedProbe.released) window.feedProbe.early = true
        if (!allowed.has(id)) window.feedProbe.invalid = true
      }
    }).observe(document, { childList: true, subtree: true })
  }, { expected: fixture.expected, feed })

  await context.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== app) return route.abort()
    if (request.method() !== 'GET') {
      writes.push(request.method())
      return route.abort()
    }
    if (url.pathname === '/api/beacon') return route.fulfill({ json: fixture.response })
    if (url.pathname.includes('recentPlays.worker')) {
      workerRequested.resolve()
      await release.promise
    }
    return route.continue()
  })

  try {
    if (width === 390) {
      const throttle = await context.newCDPSession(page)
      await throttle.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    }
    await page.goto(app, { waitUntil: 'domcontentloaded' })
    await page.getByRole('heading', { name: 'Recent plays', exact: true }).waitFor()
    await Promise.race([
      workerRequested.promise,
      new Promise((_, reject) => {
        gateTimeout = setTimeout(() => reject(new Error('The recent-plays verification worker was never requested')), 10_000)
      }),
    ])
    clearTimeout(gateTimeout)
    const timings = []
    for (const [game, action] of arcade) timings.push(await launchPractice(page, game, action))
    assert.equal(await page.locator(feed).count(), 0, 'Receipt rows appeared while proof verification was held')
    await page.evaluate(() => { window.feedProbe.released = true })
    release.resolve()
    await page.waitForFunction(({ feed, count }) => document.querySelectorAll(feed).length === count,
      { feed, count: fixture.expected.length }, { timeout: 10_000 })
    const verifiedRows = await page.locator(feed).evaluateAll(rows => rows.map(row => {
      const field = [...row.querySelectorAll('dt')].find(item => item.textContent.trim() === 'Wager transaction')
      return field?.nextElementSibling?.querySelector('code')?.textContent
    }))
    assert(verifiedRows.every((id, i) => id === fixture.expected[i]), 'Expected verified receipts in feed order')
    const { early, invalid } = await page.evaluate(() => window.feedProbe)
    assert(!early, 'A receipt was inserted before verification could finish')
    assert(!invalid, 'An invalid receipt was inserted into the ledger')
    assert.deepEqual(errors, [], 'Browser errors during feed verification')
    assert.deepEqual(writes, [], 'The read-only browser check attempted a write')
    console.log(`${width} px: verified ${verifiedRows.length} receipts, all six practice games responded with proofs stalled (${Math.round(Math.max(...timings))} ms worst first frame)`)
  } finally {
    clearTimeout(gateTimeout)
    release.resolve()
    await context.close()
  }
}

for (const origin of new Set([app, source])) {
  assert.equal((await localApi(origin, 'network')).network, 'regtest', 'Run against the local regtest Arcade')
}
const sample = fixture(await localApi(source, 'beacon'))
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
try {
  for (const width of [1440, 390]) await verifyFeed(browser, sample, width)
} finally {
  await browser.close()
}

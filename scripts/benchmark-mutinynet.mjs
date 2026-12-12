import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

const app = 'https://coinflip.mutinynet.arkade.sh'
const order = process.env.COINFLIP_BENCH_ORDER
assert(!order || /^[a-f0-9]{64}$/i.test(order), 'COINFLIP_BENCH_ORDER must be a wager transaction ID')
const games = [
  ['Slots', 'Spin reels'],
  ['Dice', 'Roll dice'],
  ['Wheel', 'Spin wheel'],
  ['Rocket', 'Launch rocket'],
  ['Lottery', 'Draw a ball'],
  ['Coinflip', 'Flip practice coin'],
]

const button = (page, name) => page.getByRole('button', { name, exact: true })
const round = value => Math.round(value)
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = (sorted.length - 1) / 2
  const median = (sorted[Math.floor(mid)] + sorted[Math.ceil(mid)]) / 2
  return { p50: round(median), worst: round(sorted.at(-1)), samples: values.map(round) }
}

async function timeDraw(page, action, mobile) {
  const wager = button(page, action)
  await wager.evaluate(el => {
    window.arcadeTiming = undefined
    el.addEventListener('click', () => {
      const start = performance.now()
      const stage = document.querySelector('.arcade-stage')
      const result = document.querySelector('.casino-result')
      const timings = window.arcadeTiming = {}
      const observe = new MutationObserver(() => {
        if (timings.drawing === undefined && stage.classList.contains('is-drawing')) {
          timings.drawing = performance.now() - start
          requestAnimationFrame(() => { timings.frame = performance.now() - start })
        }
        if (timings.drawing !== undefined && result.querySelector('strong + span')) {
          timings.reveal = performance.now() - start
          observe.disconnect()
        }
      })
      observe.observe(stage, { attributes: true, attributeFilter: ['class'] })
      observe.observe(result, { childList: true, subtree: true })
    }, { capture: true, once: true })
  })
  await (mobile ? wager.tap() : wager.click())
  await page.waitForFunction(() => window.arcadeTiming?.frame !== undefined &&
    window.arcadeTiming?.reveal !== undefined, null, { timeout: 5000 })
  return page.evaluate(() => window.arcadeTiming)
}

const noOverflow = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
async function clickUntil(page, action, selector, mobile) {
  await action.evaluate((el, target) => el.addEventListener('click', () => {
    const start = performance.now()
    if (target === '.casino-pool-hero > p') {
      const history = new MutationObserver(() => {
        if (!document.querySelector('.pool-performance .performance-result')?.getClientRects().length) return
        window.historyReady = performance.now() - start
        history.disconnect()
      })
      history.observe(document, { subtree: true, childList: true })
    }
    window.benchmarkElapsed = undefined
    const observer = new MutationObserver(() => {
      if (!document.querySelector(target)?.getClientRects().length) return
      window.benchmarkElapsed = performance.now() - start
      observer.disconnect()
    })
    observer.observe(document, { subtree: true, childList: true, characterData: true })
  }, { capture: true, once: true }), selector)
  await (mobile ? action.tap() : action.click())
  await page.waitForFunction(() => window.benchmarkElapsed !== undefined, null, { timeout: 15000 })
  return round(await page.evaluate(() => window.benchmarkElapsed))
}

async function benchmark(browser, mobile) {
  const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }
  const context = await browser.newContext({
    viewport, isMobile: mobile, hasTouch: mobile, locale: 'en-US', reducedMotion: 'no-preference', serviceWorkers: 'block',
  })
  const errors = []
  const writes = []
  await context.route(app + '/**', route => {
    const request = route.request()
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return route.continue()
    writes.push(request.method() + ' ' + new URL(request.url()).pathname)
    return route.abort()
  })
  await context.addInitScript(() => {
    const observer = new MutationObserver(() => {
      const practice = document.querySelector('.game-wager button[aria-pressed=true]')
      const play = document.querySelector('.game-wager .casino-primary')
      if (practice?.textContent.trim() === 'Practice' && play?.textContent.trim() === 'Spin reels' && !play.disabled) {
        window.practiceReady = performance.now()
        observer.disconnect()
      }
    })
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled', 'aria-pressed'] })
  })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  if (mobile) {
    const session = await context.newCDPSession(page)
    await session.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  }
  try {
    const stateResponse = page.waitForResponse(response => response.url() === app + '/api/beacon')
    await page.goto(app, { waitUntil: 'domcontentloaded' })
    assert.equal(new URL(page.url()).origin, app)
    const stateRequest = await stateResponse
    assert(stateRequest.ok(), 'Public Beacon API failed')
    const state = await stateRequest.json()
    await page.waitForFunction(() => window.practiceReady !== undefined &&
      performance.getEntriesByName('first-contentful-paint').length > 0, null, { timeout: 15000 })
    assert.equal(await button(page, 'Practice').getAttribute('aria-pressed'), 'true')
    const liveBlocked = await button(page, 'Live').isDisabled()
    if (state.status === 'delayed') assert(liveBlocked, 'Delayed settlement exposed Live for a guest')

    const load = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0]
      const resources = performance.getEntriesByType('resource').filter(entry => new URL(entry.name).origin === location.origin)
      const beacon = resources.find(entry => new URL(entry.name).pathname === '/api/beacon')
      const appBundle = [...document.scripts].find(script => script.type === 'module' && script.src)?.src
      return {
        bundle: appBundle && new URL(appBundle).pathname,
        ttfbMs: Math.round(nav.responseStart - nav.startTime),
        fcpMs: Math.round(performance.getEntriesByName('first-contentful-paint')[0].startTime),
        practiceReadyMs: Math.round(window.practiceReady),
        beaconMs: Math.round(beacon.duration),
        sameOriginTransferBytes: nav.transferSize + resources.reduce((total, entry) => total + entry.transferSize, 0),
        sameOriginEncodedBodyBytes: nav.encodedBodySize + resources.reduce((total, entry) => total + entry.encodedBodySize, 0),
      }
    })
    console.log(JSON.stringify({ viewport, cpuThrottle: mobile ? 4 : 1, ...load,
      poolState: state.status, settlementIssue: state.settlementIssue, guestLiveBlocked: liveBlocked }))

    const all = []
    for (const [game, action] of games) {
      const select = button(page, game)
      await (mobile ? select.tap() : select.click())
      const samples = []
      for (let i = 0; i < 3; i++) samples.push(await timeDraw(page, action, mobile))
      all.push(...samples)
      assert(await noOverflow(page), game + ' overflows at ' + viewport.width + ' px')
      console.log(JSON.stringify({ game, firstFrameMs: stats(samples.map(s => s.frame)), revealMs: stats(samples.map(s => s.reveal)) }))
    }
    console.log(JSON.stringify({ practice: { firstFrameMs: stats(all.map(s => s.frame)), revealMs: stats(all.map(s => s.reveal)) } }))

    if (order) {
      await page.getByText('Find a receipt by transaction ID', { exact: true }).click()
      await page.locator('#wager-lookup').fill(order)
      const response = page.waitForResponse(reply => reply.url() === app + '/api/beacon/receipts/' + order.toLowerCase())
      const notice = '.casino-lookup [role=status]'
      const receiptMs = await clickUntil(page, button(page, 'Find receipt'), notice, mobile)
      const reply = await response
      assert(reply.ok(), 'Public receipt API failed')
      const { status, admission } = await reply.json()
      const message = await page.locator(notice).innerText()
      if (admission) {
        assert.equal(status, 'pending')
        assert.equal(admission.orderTxid, order.toLowerCase())
        assert(message.includes('Awaiting settlement') && message.includes('reported by the pool'))
        assert(message.includes(admission.stakeSats.toLocaleString('en-US') + ' sats'))
        assert(message.includes('Round ' + admission.round.toLocaleString('en-US')))
        assert(!('payoutSats' in admission || 'roll' in admission))
      }
      const receiptApiMs = await page.evaluate(url => Math.round(performance.getEntriesByName(url).at(-1).duration), reply.url())
      console.log(JSON.stringify({ receipt: { status, receiptMs, receiptApiMs, message } }))
      assert(await noOverflow(page), 'Receipt lookup overflows')
    }

    const equity = '.casino-pool-hero > p'
    const history = page.waitForResponse(reply => reply.url() === app + '/api/beacon/activity')
    const poolReadyMs = await clickUntil(page, page.getByRole('link', { name: 'Liquidity pool', exact: true }), equity, mobile)
    const reply = await history
    assert(reply.ok(), 'Public pool history failed')
    const ledger = await reply.json()
    await page.locator('.pool-performance .performance-result').waitFor({ timeout: 15000 })
    const activityMs = await page.evaluate(url => Math.round(performance.getEntriesByName(url).at(-1).duration), reply.url())
    const equityLabel = await page.locator(equity).innerText()
    const nav = BigInt(equityLabel.replace(/\D/g, ''))
    assert.equal(BigInt(ledger.initialSats) + BigInt(ledger.depositsSats) - BigInt(ledger.withdrawalsSats) +
      BigInt(ledger.gamePnlSats), nav, 'Public pool history does not reconcile to displayed equity')
    assert.equal(BigInt(ledger.stakedSats) - BigInt(ledger.paidSats), BigInt(ledger.gamePnlSats))
    const rows = page.locator('.pool-performance summary')
    assert((await rows.first().innerText()).includes(ledger.head.slice(0, 8)), 'Activity at a different vault head')
    await rows.first().click()
    assert.equal(await page.locator('.pool-performance details[open] code').innerText(), ledger.head)
    assert(await noOverflow(page), 'Liquidity pool overflows')
    console.log(JSON.stringify({ pool: { poolReadyMs, activityMs, historyReadyMs: await page.evaluate(() => Math.round(window.historyReady)),
      equity: equityLabel, label: await page.locator('.casino-tag').innerText(), gamePnlSats: ledger.gamePnlSats,
      lockedStakeSats: ledger.lockedStakeSats, events: ledger.events.length } }))
    assert.deepEqual(writes, [], 'Benchmark attempted a write')
    assert.deepEqual(errors, [], 'Application reported browser errors')
  } finally { await context.close() }
}

const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH }
  : { channel: 'chrome' })
try {
  for (const mobile of [false, true]) await benchmark(browser, mobile)
} finally { await browser.close() }

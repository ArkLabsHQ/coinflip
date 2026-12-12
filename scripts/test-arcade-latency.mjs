import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

const port = Number(process.env.COINFLIP_BEACON_PORT || 49113)
assert(Number.isInteger(port) && port > 0 && port < 65536)
const app = 'http://127.0.0.1:' + port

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

async function timeDraw(page, action) {
  const wager = button(page, action)
  await wager.evaluate(el => {
    window.arcadeTiming = undefined
    el.addEventListener('click', () => {
      const start = performance.now()
      const stage = document.querySelector('.arcade-stage')
      const result = document.querySelector('.casino-result')
      const timings = window.arcadeTiming = {}

      const observe = new MutationObserver(() => {
        if (timings.dom === undefined && stage.classList.contains('is-drawing')) {
          timings.dom = performance.now() - start
          requestAnimationFrame(() => { timings.feedback = performance.now() - start })
        }
        if (result.querySelector('strong + span')) {
          timings.result = performance.now() - start
          observe.disconnect()
        }
      })
      observe.observe(stage, { attributes: true, attributeFilter: ['class'] })
      observe.observe(result, { childList: true, subtree: true })
    }, { capture: true, once: true })
  })
  await wager.click()
  await page.waitForFunction(
    () => window.arcadeTiming?.feedback !== undefined && window.arcadeTiming?.result !== undefined,
    null, { timeout: 2_500 },
  )
  return page.evaluate(() => window.arcadeTiming)
}

async function practice(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, locale: 'en-US', reducedMotion: 'no-preference' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  let beaconRequests = 0

  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== app) return route.abort()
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

    if (width === 390) {
      const session = await page.context().newCDPSession(page)
      await session.send('Emulation.setCPUThrottlingRate', { rate: 4 })
      console.log('Mobile practice with 4x CPU throttling')
    }
    await button(page, 'Rocket').click()
    await button(page, 'Launch rocket').click()
    await button(page, 'Slots').click()
    assert.equal(await page.locator('.arcade-stage.is-drawing').count(), 0, 'Navigation must interrupt practice')
    for (const [game, action] of games) {
      await button(page, game).click()
      const { dom, feedback, result } = await timeDraw(page, action)
      console.log(width + ' px', game, 'drawing state', Math.round(dom) + ' ms, frame', Math.round(feedback) + ' ms, result', Math.round(result) + ' ms')

      assert(feedback < 250, game + ' missed first feedback at ' + Math.round(feedback) + ' ms')
      assert(result < 1_100, game + ' took ' + Math.round(result) + ' ms to reveal the practice result')
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        game + ' overflows at ' + width + ' px',
      )
    }
    assert(beaconRequests > 0, 'Expected a stalled beacon request')
    assert.deepEqual(errors, [], 'Browser errors during practice')
  } finally {
    await page.close()
  }
}

const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
try {
  for (const width of [1440, 390]) await practice(browser, width)
} finally {
  await browser.close()
}

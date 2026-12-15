import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { stack, checkProject } from './beacon-regtest.mjs'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { encodeTicket } from 'arkade-coinflip/beacon-receipt'
import { ticketVariant, variantCode, winsBeaconBet, quoteBeaconBet } from 'arkade-coinflip/beacon-market'
import { playVerifiedPractice } from './test-arcade-draws.mjs'

const port = Number(process.env.COINFLIP_BEACON_PORT || 49113)
assert(Number.isInteger(port) && port > 0 && port < 65536)
const directOnly = process.argv.includes('--direct')
const app = 'http://127.0.0.1:' + port + (directOnly ? '/lanes/direct' : '')
const operator = stack.ark
const independentOnly = process.argv.includes('--independent-pool')
const liquidityOnly = process.env.COINFLIP_BEACON_LIQUIDITY_ONLY === '1'
const games = [
  ['Slots', 'Spin reels', 2], ['Dice', 'Roll dice', 65], ['Wheel', 'Spin wheel', 15],
  ['Rocket', 'Launch rocket', 255], ['Lottery', 'Draw a ball', 191], ['Coinflip', 'Place wager', 0],
]
async function api(path) {
  const response = await fetch(app + '/api/' + path, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
  assert(response.ok, 'Start the local Beacon Arcade with node scripts/beacon-local.mjs')
  return response.json()
}
const network = await api('network')
const vault = await api('beacon')
assert.equal(network.network, 'regtest')
assert.equal(network.operatorUrl, operator)
assert.equal(vault.descriptor?.network, 'regtest')
assert.equal(vault.descriptor?.operatorUrl, operator)
assert.equal(vault.descriptor?.beacon?.games, 2)
checkProject()
const info = await fetch(operator + '/v1/info', { redirect: 'error', signal: AbortSignal.timeout(10_000) }).then(r => r.json())
assert.equal(info.network, 'regtest')
assert(info.version?.endsWith('-quicknet'))
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
const errors = []
const button = (page, name) => page.getByRole('button', { name, exact: true })
async function openTable(width) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, locale: 'en-US', reducedMotion: 'reduce' })
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/plausible.io/**', route => route.abort())
  await page.goto(app + '/')
  await page.getByRole('heading', { name: 'Triple Spin', exact: true }).waitFor()
  return page
}
async function practice(width) {
  const page = await openTable(width)
  assert.equal(await button(page, 'Practice').getAttribute('aria-pressed'), 'true')
  for (const [game, action] of games) {
    await button(page, game).click()
    if (game === 'Dice' || game === 'Rocket') {
      const rate = button(page, '7.92×')
      await rate.click()
      assert.equal(await rate.getAttribute('aria-pressed'), 'true')
      const clear = await page.locator('.target-picker').evaluate(el =>
        el.querySelector('output').getBoundingClientRect().bottom <= el.querySelector('input').getBoundingClientRect().top)
      assert(clear, 'Target overlaps slider')
    }
    await playVerifiedPractice(page, game === 'Coinflip' ? 'Flip practice coin' : action)
    assert(await page.evaluate(() => document.documentElement.scrollWidth) <= width, game + ' overflows')
  }
  await page.getByRole('link', { name: 'How it works', exact: true }).click()
  await page.getByText('Why is my wager still queued?', { exact: true }).waitFor()
  await page.getByText(/unaccepted tickets become refundable after 45 seconds/i).waitFor()
  await page.getByText('My wager is taking longer than expected', { exact: true }).click()
  await page.getByText(/checks funded tickets automatically/i).waitFor()
  assert(await page.evaluate(() => document.documentElement.scrollWidth) <= width, 'Queue rules overflow')
  await page.close()
  console.log('Practice draws verified and queue rules passed at', width, 'px')
}

async function settlementNotice() {
  const width = 390
  const page = await openTable(width)
  const snapshot = vault.snapshot
  assert(snapshot?.outpoint, 'Expected a funded local vault')
  const issue = { status: 'delayed', settlementIssue: 'unsupported-proof' }
  const stake = 500
  const script = Uint8Array.of(0x51, 32, ...new Uint8Array(32).fill(1))
  const ticket = encodeTicket(script, stake, 'heads', 1797074751, new Uint8Array(16))
  const funded = {
    ...snapshot, phase: 'funded', valueSats: String(BigInt(snapshot.valueSats) + BigInt(stake)),
    batch: { round: 34757129, ticketsHex: Buffer.from(ticket).toString('hex') },
  }
  let state = { ...vault, ...issue, snapshot: funded }
  await page.route(app + '/api/beacon', route => route.fulfill({ json: state }))
  try {
    await page.reload({ waitUntil: 'domcontentloaded' })
    const notice = page.getByText('The operator could not verify the draw signature.', { exact: false })
    await notice.waitFor()
    await button(page, 'Live').click()
    assert.equal(await button(page, 'Live').getAttribute('aria-pressed'), 'true')
    assert(await button(page, 'Wagers unavailable').isDisabled())
    assert(await page.evaluate(() => document.documentElement.scrollWidth) <= width, 'Settlement notice overflows')
    const { lanes } = await api('lanes')
    const spare = lanes.find(name => name !== 'primary')
    if (spare) {
      await page.locator('[data-pool="' + spare + '"]').filter({ hasText: 'Review' }).waitFor()
      const alternative = page.locator('.pool-alternative a')
      assert.equal(await alternative.count(), 0, 'Same signer may reject proofs on both pools')
      state = { ...state, settlementIssue: 'proof-unavailable' }
      await button(page, 'Check again').click()
      await page.getByText('Waiting for a verified draw from Quicknet.', { exact: false }).waitFor()
      assert.equal(await alternative.count(), 0, 'A relay failure must not clear the known refusal')
      await page.reload({ waitUntil: 'domcontentloaded' })
      await alternative.waitFor()
      assert.equal(await alternative.getAttribute('href'), '/lanes/' + spare + '/?game=slots')
      await button(page, 'Coinflip').click()
      assert.equal(await alternative.getAttribute('href'), '/lanes/' + spare + '/?game=coin')
      assert(await page.evaluate(() => document.documentElement.scrollWidth) <= width, 'Other pool link overflows')
      await alternative.click()
      await page.waitForURL(app + '/lanes/' + spare + '/?game=coin')
      await page.getByRole('heading', { name: 'Coinflip', exact: true }).waitFor()
      assert.equal(await button(page, 'Practice').getAttribute('aria-pressed'), 'true')
      await page.goto(app)
    }
    state = { ...state, snapshot: { ...funded, valueSats: snapshot.navSats } }
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByText('The pending stakes could not be reconciled.', { exact: false }).waitFor()
    await button(page, 'Live').click()
    assert(await button(page, 'Wagers unavailable').isDisabled())
    state = { ...vault, ...issue, snapshot: { ...snapshot, phase: 'idle', batch: null, readyForOperations: true } }
    await button(page, 'Check again').click()
    await page.locator('.live-pause').waitFor({ state: 'hidden' })
    assert.equal(await button(page, 'Live').getAttribute('aria-pressed'), 'true')
    assert(!await button(page, 'Set up wallet').isDisabled())
    console.log('Settlement notice is visible on mobile and clears when the funded batch is gone')
  } finally { await page.close() }
}
async function fund(page) {
  await button(page, 'Live').click()
  await button(page, 'Set up wallet').click()
  await button(page, 'Create wallet to play').click()
  await button(page, 'Generate Wallet').click()
  await page.getByRole('checkbox', { name: /safely stored/i }).check()
  await button(page, 'Continue').click()
  await button(page, 'Open wallet').click()
  const receive = page.getByRole('link', { name: 'Open in wallet' })
  const uri = new URL(await receive.getAttribute('href'))
  assert.equal(uri.protocol, 'bitcoin:')
  assert.match(uri.searchParams.get('ark'), /^tark1[a-z0-9]+$/)
  assert.match(uri.pathname, /^bcrt1[a-z0-9]+$/)
  // Use fresh boarding funds even after the operator CLI's own test coins have expired.
  const cli = fileURLToPath(new URL('./regtest.mjs', import.meta.url))
  const regtest = (...args) => execFileSync(process.execPath, [cli, ...args, '--env', stack.envFile],
    { env: { ...process.env, ...stack.env }, timeout: 60_000 })
  // After a long idle period the confirmation block can advance median time
  // by an entire boarding delay. Catch up before creating the test output.
  const tip = JSON.parse(regtest('rpc', 'getblockchaininfo').toString())
  assert.equal(tip.chain, 'regtest')
  const delay = Number(info.boardingExitDelay)
  if (delay >= 512 && Date.now() / 1000 - tip.mediantime >= delay - 120) {
    regtest('mine', '6')
    console.log('Advanced the idle regtest median time before boarding')
  }
  const delayed = process.env.COINFLIP_TEST_UNCONFIRMED === '1'
  if (delayed) {
    regtest('faucet', uri.pathname, '0.001')
    await page.getByText(/waiting for confirmation before they can be settled/).waitFor({ timeout: 60_000 })
    assert.equal(await button(page, 'Settle Into Ark').count(), 0)
    console.log('Unconfirmed deposit visible before mining')
    regtest('mine', '1')
  } else regtest('faucet', uri.pathname, '0.001', '--confirm')
  const balance = page.locator('.wallet-drawer .balance-amount').filter({ hasText: /100,?000/ })
  const settle = button(page, 'Settle Into Ark')
  await settle.or(balance).first().waitFor({ timeout: delayed ? 25_000 : 60_000 })
  if (!await balance.isVisible() && await settle.isVisible()) await settle.click()
  await balance.waitFor({ timeout: 90_000 })
  console.log('Boarded 100,000 regtest sats')
  await button(page, 'Close').click()
  await page.getByRole('dialog', { name: 'Wallet' }).waitFor({ state: 'hidden' })
  await page.reload()
  await page.getByRole('heading', { name: 'Triple Spin', exact: true }).waitFor()
  // Wait for wallet hydration before selecting Live. The initial public table can render first.
  await button(page, 'Open wallet').filter({ hasText: /100,?000 sats/ }).waitFor()
  await button(page, 'Live').click()
  await prepareWager(page, 'Spin reels · 1,000 sats')
}
function wagerButton(page, action) {
  return button(page, action).or(button(page, 'Queue for next batch'))
}
async function prepareWager(page, action) {
  await page.locator('.draw-source').filter({ hasText: directOnly ? 'drand evmnet' : 'drand Quicknet' }).waitFor().catch(async error => {
    const source = await page.locator('.draw-source').textContent()
    const livePressed = await button(page, 'Live').getAttribute('aria-pressed')
    const alerts = await page.locator('.game-wager [role=alert], .game-wager [role=status]').allTextContents()
    throw new Error('Expected live play, saw ' + source + ' (Live pressed: ' + livePressed + '). ' + alerts.join(' '), { cause: error })
  })
  await page.getByLabel('Stake', { exact: true }).fill('1000')
  await button(page, 'Renew wallet coins first').or(wagerButton(page, action)).waitFor()
  if (await button(page, 'Renew wallet coins first').isVisible()) {
    await button(page, 'Review wallet renewal').click()
    await button(page, 'Sign wallet renewal').click()
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 90_000 })
  }
}
function receiptDetails(page, orderTxid) {
  return page.locator('.casino-receipts details[open]').filter({
    has: page.locator('code').filter({ hasText: new RegExp('^' + orderTxid + '$') }),
  })
}
async function verifyDraw(details) {
  await button(details, 'Verify settlement').click()
  await details.getByText('Verified the signature, ticket, draw and settlement outputs.').waitFor()
}
async function settledWager(page, orderTxid) {
  await page.locator('.casino-result strong + span, .game-wager [role=alert]').first().waitFor({ timeout: 90_000 })
  const failure = page.locator('.game-wager [role=alert]')
  if (await failure.isVisible()) throw new Error(await failure.innerText())
  const details = orderTxid ? receiptDetails(page, orderTxid) : page.locator('.casino-receipts details[open]').first()
  await verifyDraw(details)
  const id = await details.locator('.casino-proof > div').filter({ hasText: 'Wager transaction' }).locator('code').innerText()
  assert.match(id, /^[a-f0-9]{64}$/)
  return id
}
async function holdMainWagerLookup(page) {
  // Stall one index read for the already funded order. Wallet submission and
  // settlement run normally, and we release the actual response before checking it.
  const found = Promise.withResolvers()
  const path = operator + '/v1/indexer/vtxos?*'
  const gate = Promise.withResolvers()
  let heldOrder
  const pauseReceipt = async route => {
    const points = new URL(route.request().url()).searchParams.getAll('outpoints')
    if (points.length === 1 && !heldOrder) {
      const confirmed = await page.evaluate(() => {
        const key = Object.keys(localStorage).find(key => /^coinflip:beacon-order:v1:regtest:[a-f0-9]{64}$/.test(key))
        const stage = key && JSON.parse(localStorage.getItem(key)).stage
        return stage?.confirmed && stage.arkTxid
      })
      if (!heldOrder && confirmed && points[0] === confirmed + ':0') {
        heldOrder = confirmed
        found.resolve(confirmed)
        await gate.promise
      }
    }
    await route.continue()
  }
  await page.route(path, pauseReceipt)
  return {
    found: found.promise,
    get order() { return heldOrder },
    async release() {
      gate.resolve()
      await page.unroute(path, pauseReceipt)
    },
  }
}

async function practiceDuringLiveWager(page, place) {
  const lookup = await holdMainWagerLookup(page)
  const stage = page.locator('.arcade-stage[data-game="slots"]')
  let firstSpin
  try {
    assert(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches))
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    firstSpin = await stage.evaluateHandle(el => {
      const sample = { animation: undefined, observer: undefined }
      sample.observer = new MutationObserver(() => {
        if (!el.classList.contains('is-drawing') || el.classList.contains('is-waiting')) return
        sample.animation = el.querySelector('.arcade-reel-strip')?.getAnimations()[0]
        sample.observer.disconnect()
      })
      sample.observer.observe(el, { attributes: true, attributeFilter: ['class'] })
      return sample
    })
    await place.click()
    await page.locator('.arcade-stage[data-game="slots"].is-waiting').waitFor({ timeout: 15_000 })
    await page.locator('.casino-result').filter({ hasText: 'Confirming ticket' }).waitFor()
    const motion = await firstSpin.evaluate(({ animation }) => {
      const reel = document.querySelector('.arcade-stage.is-waiting .arcade-reel-strip')
      return {
        continuous: !!animation && (reel?.getAnimations().includes(animation) ?? false),
        running: animation?.playState === 'running',
        transform: reel && getComputedStyle(reel).transform,
      }
    })
    assert(motion.continuous && motion.running, 'Slot reels restarted or stopped during confirmation')
    await page.waitForFunction(previous => {
      const reel = document.querySelector('.arcade-stage.is-waiting .arcade-reel-strip')
      return reel && getComputedStyle(reel).transform !== previous
    }, motion.transform, { timeout: 1000 })
    assert.equal(await page.locator('.casino-result strong + span').count(), 0)
    assert(await page.locator('.game-wager .casino-primary').isDisabled())
    if (process.env.ARCADE_CAPTURE) await page.screenshot({ path: process.env.ARCADE_CAPTURE + '-waiting.png' })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    assert.equal(await stage.evaluate(el => el.getAnimations({ subtree: true }).length), 0)
    assert(await stage.locator('.arcade-reel-pending').first().isVisible(), 'Missing static reels for reduced motion')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await button(page, 'Practice').click()
    await button(page, 'Dice').click()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByLabel('Stake', { exact: true }).fill('5')
    await playVerifiedPractice(page, 'Roll dice')
    assert.match(await page.locator('.live-ticket').innerText(), /Live Slots · 1,000 sats/)
    assert.equal(await page.locator('.live-ticket .round-clock').count(), 1)
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.match(lookup.order, /^[a-f0-9]{64}$/)
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }))
    const bottom = await button(page, 'Roll dice').evaluate(el => el.getBoundingClientRect().bottom)
    assert(bottom <= 844, 'Practice action below mobile viewport at ' + bottom)
    if (process.env.ARCADE_CAPTURE) await page.screenshot({ path: process.env.ARCADE_CAPTURE + '-practice.png' })
    console.log('Verified continuous Slots motion during confirmation, reduced-motion fallback and mobile Practice Dice.')
  } finally {
    await lookup.release()
    await firstSpin?.evaluate(({ observer }) => observer.disconnect())
    await firstSpin?.dispose()
    await page.emulateMedia({ reducedMotion: 'reduce' })
  }
  const demo = await page.locator('.casino-result').innerText()
  await button(page, 'View result').waitFor({ timeout: 90_000 })
  assert.equal(await page.locator('.casino-result').innerText(), demo)
  assert.equal(await page.getByLabel('Stake', { exact: true }).inputValue(), '5')
  if (process.env.ARCADE_CAPTURE) await page.screenshot({ path: process.env.ARCADE_CAPTURE + '-result.png' })
  await button(page, 'View result').click()
  assert.equal(await page.getByLabel('Stake', { exact: true }).inputValue(), '1000')
  assert.equal(await stage.evaluate(el => el.getAnimations({ subtree: true }).length), 0)
  await page.setViewportSize({ width: 1440, height: 900 })
  return lookup.order
}
async function play(page) {
  const orders = new Set()
  for (const [game, action, code] of games) {
    await button(page, game).click()
    if (game === 'Dice') await page.getByRole('slider').press('Home')
    if (game === 'Rocket') await page.getByRole('slider').press('End')
    if (game === 'Wheel') await button(page, '8').click()
    if (game === 'Lottery') await page.getByLabel('Your number').selectOption({ label: '64' })
    const place = wagerButton(page, game === 'Coinflip' ? action : action + ' · 1,000 sats')
    const held = game === 'Slots' ? await practiceDuringLiveWager(page, place) : await place.click()
    const id = await settledWager(page, held)
    if (held) assert.equal(id, held)
    assert(!orders.has(id))
    orders.add(id)
    const { receipt } = await api('beacon/receipts/' + id)
    assert.equal(receipt.code, code)
    assert.equal(receipt.stakeSats, 1000)
    console.log(game, id, 'Quicknet round', receipt.round, 'payout', receipt.payoutSats, 'sats')
  }
  return [...orders][0]
}
async function liquidity(page, playedOrder) {
  await page.getByRole('link', { name: 'Liquidity pool', exact: true }).click()
  const amount = async locator => Number((await locator.innerText()).replace(/[^0-9]/g, ''))
  const shareUnits = text => {
    const match = /^(\d+)(?:\.(\d{1,6}))?/.exec(text.trim().replaceAll(',', ''))
    assert(match, 'Expected a share amount in ' + text)
    return BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0'))
  }
  const nav = () => amount(page.locator('.casino-pool-hero > p'))
  const quote = page.locator('.casino-quote dd').last()
  const held = async () => shareUnits(await page.locator('.casino-position-stats dd').first().innerText())
  const performance = page.getByRole('region', { name: 'Pool performance', exact: true })
  const fee = (sats, bps) => (sats * BigInt(bps) + 9999n) / 10000n
  const accounting = async (equity, previousHead) => {
    let failure
    const deadline = Date.now() + 15_000
    do {
      try {
        const { snapshot, renewalWatch } = await api('beacon')
        assert.equal(BigInt(snapshot.navSats), BigInt(equity))
        assert.notEqual(snapshot.outpoint.txid, previousHead)
        const activity = await api('beacon/activity')
        assert.equal(activity.head, snapshot.outpoint.txid)
        for (const field of ['initialSats', 'depositsSats', 'withdrawalsSats', 'feesSats', 'stakedSats', 'paidSats', 'gamePnlSats', 'lockedStakeSats']) {
          assert.match(activity[field], /^-?\d+$/, field)
        }
        assert.equal(BigInt(activity.stakedSats) - BigInt(activity.paidSats), BigInt(activity.gamePnlSats))
        assert.equal(BigInt(activity.initialSats) + BigInt(activity.depositsSats) - BigInt(activity.withdrawalsSats) +
          BigInt(activity.gamePnlSats), BigInt(equity))
        assert.equal(activity.lockedStakeSats, '0')
        return { activity, snapshot, renewalWatch }
      } catch (error) {
        failure = error
        await wait(500)
      }
    } while (Date.now() < deadline)
    throw new Error('Public activity did not catch up to the vault', { cause: failure })
  }
  const current = async (previous, kind, sats, fees) => {
    const next = await accounting(await nav(), previous.activity.head)
    const before = previous.activity
    const after = next.activity
    const field = kind === 'deposit' ? 'depositsSats' : 'withdrawalsSats'
    assert.equal(BigInt(after[field]) - BigInt(before[field]), sats)
    assert.equal(BigInt(after.feesSats) - BigInt(before.feesSats), fees)
    assert.equal(after.initialSats, before.initialSats)
    assert.equal(after.gamePnlSats, before.gamePnlSats)
    const event = after.events.find(event => event.txid === after.head)
    assert.equal(event?.kind, kind)
    assert.equal(event.amountSats, String(sats))
    assert.equal(event.feeSats, String(fees))
    const row = performance.locator('summary').filter({ hasText: kind === 'deposit' ? 'Deposit' : 'Withdrawal paid' })
      .filter({ hasText: after.head.slice(0, 8) })
    await row.waitFor({ timeout: 15_000 })
    await row.click()
    assert.equal(await row.locator('..').locator('code').innerText(), after.head)
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Pool performance overflows')
    return next
  }
  let latest = await accounting(await nav())
  const deposit = async sats => {
    await page.getByLabel('Amount to deposit').fill(String(sats))
    await button(page, 'Review deposit').click()
    const before = await nav()
    const shares = shareUnits(await quote.innerText())
    await button(page, 'Confirm deposit').click()
    await page.getByText('Deposit complete', { exact: true }).waitFor({ timeout: 90_000 })
    assert.equal(await nav() - before, sats)
    latest = await current(latest, 'deposit', BigInt(sats), fee(BigInt(sats), vault.descriptor.beacon.depositFeeBps))
    return shares
  }
  const larger = await deposit(20_000)
  const smaller = await deposit(10_000)
  assert(larger > smaller && smaller > 0n)
  assert.equal(await held(), larger + smaller)
  await page.getByText('2 redeemable lots', { exact: false }).waitFor()

  async function checkPosition(lotShares, deposits) {
    let supply = BigInt(latest.snapshot.supply), equity = BigInt(latest.snapshot.navSats), net = 0n
    for (const shares of lotShares) {
      const gross = shares * equity / supply
      const payout = shares === supply ? gross : gross - fee(gross, vault.descriptor.beacon.withdrawalFeeBps)
      net += payout
      equity -= payout
      supply -= shares
    }
    await button(page, 'Check my return').click()
    await page.locator('.position-cost').waitFor({ timeout: 35000 })
    assert.equal(await amount(page.locator('.position-cost')), deposits)
    assert.equal(BigInt((await page.locator('.position-pnl').innerText()).replace(/[^0-9-]/g, '')), net - BigInt(deposits))
    assert.equal(await amount(page.locator('.position-net dd')), Number(net))
    await button(page, 'Open wallet').click()
    const drawer = page.getByRole('dialog', { name: 'Wallet' })
    try {
      await button(drawer, 'Pools').click()
      const position = drawer.locator('[data-position="primary"]')
      await position.locator('.pnl').filter({ hasText: /[0-9]/ }).waitFor({ timeout: 35_000 })
      assert.equal(await amount(position.locator('.net strong')), Number(net))
      assert.equal(BigInt((await position.locator('.pnl').innerText()).replace(/[^0-9-]/g, '')), net - BigInt(deposits))
      assert.equal(await position.locator('a').getAttribute('href'), '/pool')
      assert(await drawer.evaluate(el => el.scrollWidth <= el.clientWidth), 'Wallet positions overflow')
      if (process.env.ARCADE_CAPTURE) await drawer.screenshot({ path: process.env.ARCADE_CAPTURE + '-wallet-' + page.viewportSize().width + '.png' })
    } finally {
      await button(drawer, 'Close').click()
      await drawer.waitFor({ state: 'hidden' })
    }
  }
  await checkPosition([larger, smaller], 30_000)
  if (process.env.ARCADE_CAPTURE) await page.locator('.casino-pool-position').screenshot({ path: process.env.ARCADE_CAPTURE + '-position.png' })

  await button(page, 'Withdraw').click()
  const lots = page.getByLabel('Share lot', { exact: true })
  const options = lots.locator('option')
  assert.equal(await options.count(), 2)
  const withdraw = async shares => {
    await button(page, 'Max this lot').click()
    assert.equal(shareUnits(await page.getByLabel('Shares to redeem').inputValue()), shares)
    await button(page, 'Review withdrawal').click()
    const before = await nav()
    const supply = BigInt(latest.snapshot.supply)
    const gross = shares * BigInt(before) / supply
    const fees = shares === supply ? 0n : fee(gross, vault.descriptor.beacon.withdrawalFeeBps)
    const payout = await amount(quote)
    assert.equal(BigInt(payout), gross - fees)
    assert(payout > 0)
    await button(page, 'Confirm withdrawal').click()
    await page.getByText('Withdrawal complete', { exact: true }).waitFor({ timeout: 90_000 })
    assert.equal(before - await nav(), payout)
    latest = await current(latest, 'withdrawal', BigInt(payout), fees)
  }
  const checkLayout = async width => {
    await page.setViewportSize({ width, height: 900 })
    assert(await lots.isVisible(), 'The share lot selector is missing at ' + width + ' px')
    assert(await page.evaluate(() => document.documentElement.scrollWidth) <= width, 'Liquidity view overflows at ' + width + ' px')
  }
  await checkLayout(390)
  await lots.selectOption({ index: 1 })
  await withdraw(smaller)
  assert.equal(await held(), larger)
  assert.equal(await page.locator('.position-cost').count(), 0, 'Previous lot cost survived a withdrawal')
  await checkPosition([larger], 20_000)
  if (process.env.ARCADE_CAPTURE) await page.locator('.casino-pool-position').screenshot({ path: process.env.ARCADE_CAPTURE + '-position-mobile.png' })
  if (process.env.ARCADE_CAPTURE) await performance.screenshot({ path: process.env.ARCADE_CAPTURE + '-pool-activity.png' })
  assert.equal(await options.count(), 1)
  await checkLayout(1440)
  await withdraw(larger)
  assert.equal(await held(), 0n)
  assert.equal(await page.locator('.position-pnl').count(), 0, 'Closed position still shows estimated returns')
  const activityViewport = page.viewportSize()
  await page.setViewportSize({ width: 390, height: 844 })
  const drawer = page.getByRole('dialog', { name: 'Wallet', exact: true })
  try {
    await button(page, 'Open wallet').click()
    await button(drawer, 'Activity').click()
    const history = drawer.getByRole('region', { name: 'Wallet activity', exact: true })
    const deposits = history.locator('[data-activity="pool-deposit"]').filter({ has: page.getByText('Pool deposit', { exact: true }) })
    const withdrawals = history.locator('[data-activity="pool-withdrawal"]').filter({ has: page.getByText('Pool withdrawal', { exact: true }) })
    const ready = async timeout => {
      await Promise.all([deposits.nth(1).waitFor({ timeout }), withdrawals.nth(1).waitFor({ timeout })])
    }
    try { await ready(15_000) } catch {
      await button(history, 'Refresh').click({ timeout: 15_000 })
      await ready(30_000)
    }
    const lastPayout = Number(latest.activity.events.find(event => event.txid === latest.activity.head).amountSats)
    assert.match(await withdrawals.first().locator('.amount strong').innerText(), new RegExp('^\\+' + lastPayout.toLocaleString('en-US')))
    assert.equal(await deposits.count(), 2)
    assert.equal(await withdrawals.count(), 2)
    const netAmounts = rows => rows.locator('.amount strong').evaluateAll(nodes =>
      nodes.map(node => Number(node.textContent.replace(/[^0-9-]/g, ''))).sort((a, b) => a - b))
    assert.deepEqual(await netAmounts(deposits), [-20_000, -10_000])
    await deposits.first().locator('summary').click()
    assert.equal(await deposits.first().locator('.tx button').count(), 2)
    await deposits.first().locator('summary').click()
    if (playedOrder) {
      for (const [game] of games) {
        await history.locator('[data-activity="wager"]').getByText(game + ' wager', { exact: true }).waitFor()
      }
      const { receipt } = await api('beacon/receipts/' + playedOrder)
      const wager = history.locator('[data-activity="wager"]').filter({ has: page.getByText('Slots wager', { exact: true }) })
      const outcome = receipt.payoutSats > receipt.stakeSats ? 'Won' : receipt.payoutSats === 0 ? 'Lost' : 'Settled'
      assert.equal(await wager.locator('.amount span').innerText(), outcome)
      if (receipt.payoutSats > 0) await history.getByText('Slots payout', { exact: true }).waitFor()
    }
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Wallet activity overflows')
    assert(await drawer.evaluate(el => el.scrollWidth <= el.clientWidth), 'Wallet activity drawer overflows')
    if (process.env.ARCADE_CAPTURE) await drawer.screenshot({ path: process.env.ARCADE_CAPTURE + '-activity.png' })
    console.log('Wallet activity matches indexed pool deposits and withdrawal credits at 390 px' + (playedOrder ? ', with all six wagers labeled' : ''))
  } finally {
    if (await drawer.isVisible()) await button(drawer, 'Close').click()
    await drawer.waitFor({ state: 'hidden' })
    if (activityViewport) await page.setViewportSize(activityViewport)
  }
  const guest = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'en-US' })
  try {
    await guest.route('**/plausible.io/**', route => route.abort())
    await guest.goto(app + '/pool', { waitUntil: 'domcontentloaded' })
    const region = guest.getByRole('region', { name: 'Pool performance', exact: true })
    await region.getByRole('heading', { name: 'Recent pool activity', exact: true }).waitFor()
    await region.locator('summary').filter({ hasText: latest.activity.head.slice(0, 8) }).waitFor()
    assert.equal(await amount(guest.locator('.casino-pool-hero > p')), await nav())
    const renewal = guest.locator('.vault-renewal')
    await renewal.locator('summary').click()
    assert.equal(await renewal.locator('code').innerText(), latest.snapshot.outpoint.txid + ':0')
    const expiry = latest.snapshot.expiresAt
    const opens = expiry - Math.max(7200, latest.snapshot.recoveryMarginSeconds + 4800) * 1000
    const times = [expiry, opens, opens + 600_000]
    // Executor gets a second ten-minute handoff window before the keeper takes priority.
    if (latest.renewalWatch?.status !== 'keeper-only') times.push(opens + 1_200_000)
    assert.deepEqual(await renewal.locator('time').evaluateAll(nodes => nodes.map(node => node.dateTime)),
      times.map(ms => new Date(ms).toISOString()))
    await region.getByRole('button', { name: 'Check with Arkade', exact: true }).click()
    await region.getByText('Matches the Arkade index', { exact: true }).waitFor({ timeout: 35000 })
    assert(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Guest pool view overflows')
  } finally { await guest.close() }
  console.log('Two LP deposits and individual redemptions verified in public pool activity at 390 and 1440 px')
}
async function lookup(page, orderTxid) {
  const form = page.locator('.casino-lookup')
  if (await form.getAttribute('open') === null) await form.locator('summary').click()
  await page.getByLabel('Wager transaction ID').fill(orderTxid)
  await button(page, 'Find receipt').click()
  await form.getByText('Indexed settlement verified.', { exact: true }).waitFor()
  return receiptDetails(page, orderTxid)
}

async function savedWager(page) {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find(key => /^coinflip:beacon-order:v1:regtest:[a-f0-9]{64}$/.test(key))
    if (!key) return null
    const { descriptor, stage } = JSON.parse(localStorage.getItem(key))
    return { controlAssetId: descriptor.controlAssetId, orderTxid: stage.arkTxid, signed: !!stage.finalizeCheckpointTxs,
      confirmed: !!stage.confirmed }
  })
}

async function recoverAfterReload(page, previousOrder) {
  const action = 'Spin reels · 1,000 sats'
  await page.goto(app)
  await page.getByRole('heading', { name: 'Triple Spin', exact: true }).waitFor()
  assert.equal(await button(page, 'Practice').getAttribute('aria-pressed'), 'true')
  await verifyDraw(await lookup(page, previousOrder))
  await button(page, 'Live').click()
  await prepareWager(page, action)

  await page.evaluate(() => {
    const persist = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (/^coinflip:beacon-order:v1:regtest:[a-f0-9]{64}$/.test(key) && JSON.parse(value).stage.confirmed) {
        Storage.prototype.setItem = persist
        throw new Error('Simulated interruption after indexed funding')
      }
      persist.call(this, key, value)
    }
  })
  await wagerButton(page, action).click()
  await page.getByRole('alert').filter({ hasText: 'Simulated interruption after indexed funding' }).waitFor()
  const journal = await savedWager(page)
  const pendingOrder = journal?.orderTxid
  assert.match(pendingOrder, /^[a-f0-9]{64}$/)
  assert.notEqual(pendingOrder, previousOrder)
  assert.deepEqual(journal, { controlAssetId: vault.descriptor.controlAssetId, orderTxid: pendingOrder, signed: true, confirmed: false })

  const publicState = app + '/api/beacon'
  await page.route(publicState, route => route.abort())
  try {
    await page.reload()
    await button(page, 'Resume pending wager').click()
    assert.equal(await settledWager(page, pendingOrder), pendingOrder)
  } finally { await page.unroute(publicState) }
  const { receipt } = await api('beacon/receipts/' + pendingOrder)
  assert.equal(receipt.code, 2)
  assert.equal(receipt.stakeSats, 1000)
  console.log('Resumed funded Arcade wager after reload with its public state API offline')
}

async function watchWagerAfterReload(page) {
  const action = 'Spin reels · 1,000 sats'
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(app, { waitUntil: 'domcontentloaded' })
  await button(page, 'Live').click()
  await prepareWager(page, action)
  const balance = button(page, 'Open wallet').filter({ hasText: /[\d,]+ sats/ })
  const startingBalance = Number((await balance.innerText()).replace(/\D/g, ''))
  const indexReads = operator + '/v1/indexer/vtxos?*'
  const publicState = app + '/api/beacon'
  const gate = Promise.withResolvers()
  const submits = []
  let orderTxid
  let reloading = false
  function isOrderRead(request) {
    const url = new URL(request.url())
    const points = url.searchParams.getAll('outpoints')
    return url.origin === operator && url.pathname === '/v1/indexer/vtxos' &&
      points.length === 1 && points[0] === orderTxid + ':0'
  }
  const trackSubmit = request => {
    const url = new URL(request.url())
    if (url.origin === operator && request.method() === 'POST' && /^\/v1\/tx\/(submit|finalize)$/.test(url.pathname)) {
      submits.push({ path: url.pathname, reloading })
    }
  }
  const pauseReceipt = async route => {
    const previousPage = !reloading
    const points = new URL(route.request().url()).searchParams.getAll('outpoints')
    if (!orderTxid && points.length === 1) {
      const journal = await savedWager(page)
      if (journal?.confirmed && points[0] === journal.orderTxid + ':0') orderTxid = journal.orderTxid
    }
    if (orderTxid && isOrderRead(route.request())) await gate.promise
    await route.continue().catch(error => {
      if (!previousPage || !reloading) throw error
    })
  }
  const offline = route => route.abort()
  page.on('request', trackSubmit)
  await page.route(indexReads, pauseReceipt)
  try {
    await wagerButton(page, action).click()
    await page.locator('.casino-result').filter({ hasText: 'Confirming ticket' }).waitFor({ timeout: 15_000 })
    const journal = await savedWager(page)
    assert.equal(journal?.confirmed, true)
    orderTxid = journal.orderTxid
    assert.match(orderTxid, /^[a-f0-9]{64}$/)
    await page.route(publicState, offline)
    reloading = true
    const reloadedRead = page.waitForRequest(isOrderRead, { timeout: 15_000 })
    await Promise.all([reloadedRead, page.reload({ waitUntil: 'domcontentloaded' })])
    const savedCard = page.locator('[aria-label="Saved wager"]')
    await savedCard.waitFor()
    assert.equal(await savedCard.locator('code').innerText(), orderTxid)
    assert(await button(savedCard, 'Copy wager ID').isEnabled())
    assert(await page.evaluate(() => document.documentElement.scrollWidth) <= 390, 'Saved wager overflows at 390 px')
    if (process.env.ARCADE_CAPTURE) await savedCard.screenshot({ path: process.env.ARCADE_CAPTURE + '-saved.png' })
    await button(page, 'Practice').click()
    await button(page, 'Dice').click()
    await playVerifiedPractice(page, 'Roll dice')
    const practiceResult = await page.locator('.casino-result').innerText()
    assert.equal(await button(page, 'View result').count(), 0)
    gate.resolve()
    await button(page, 'View result').waitFor({ timeout: 90_000 })
    await savedCard.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('.casino-result').innerText(), practiceResult)
    await button(page, 'View result').click()
    assert.equal(await settledWager(page, orderTxid), orderTxid)
    assert.equal(await savedWager(page), null)
    const { receipt } = await api('beacon/receipts/' + orderTxid)
    assert.equal(receipt.code, 2)
    assert.equal(receipt.stakeSats, 1000)
    const expectedBalance = (startingBalance - receipt.stakeSats + receipt.payoutSats).toLocaleString('en-US') + ' sats'
    await button(page, 'Open wallet').filter({ hasText: expectedBalance }).waitFor()

    await page.reload({ waitUntil: 'domcontentloaded' })
    assert.equal(page.viewportSize().width, 390)
    await button(page, 'Your wagers').waitFor()
    await button(page, 'Your wagers').click()
    const savedReceipt = receiptDetails(page, orderTxid)
    await savedReceipt.waitFor()
    await verifyDraw(savedReceipt)
    await button(page, 'Show older wagers').click()
    await page.locator('.casino-receipts details').nth(5).waitFor()
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 844 })
      assert(await page.evaluate(() => document.documentElement.scrollWidth) <= width, 'Personal wagers overflow at ' + width)
      if (process.env.ARCADE_CAPTURE) await page.locator('.casino-ledger').screenshot({ path: process.env.ARCADE_CAPTURE + '-history-' + width + '.png' })
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await button(page, 'All plays').click()
    await savedReceipt.waitFor({ state: 'hidden' })
    await button(page, 'Practice').click()
    await button(page, 'Dice').click()
    await playVerifiedPractice(page, 'Roll dice')
    await button(page, 'Open wallet').filter({ hasText: expectedBalance }).waitFor()
    await button(page, 'Resume pending wager').waitFor({ state: 'hidden' })
    assert.equal(await savedWager(page), null)

    // A fully signed submission may already be indexed before the optional finalize call.
    assert.deepEqual(submits.filter(request => request.reloading), [])
    assert.equal(submits[0]?.path, '/v1/tx/submit')
    assert.equal(submits.filter(request => request.path === '/v1/tx/submit').length, 1)
    assert(submits.length <= 2)
    console.log('Recovered a confirmed wager and reverified it from Your wagers after a second mobile reload with the public state API offline. Verified one charge.')
  } finally {
    gate.resolve()
    await page.unroute(indexReads, pauseReceipt)
    await page.unroute(publicState, offline)
    page.off('request', trackSubmit)
  }
}

async function guestSettlement(orderTxid) {
  const { receipt } = await api('beacon/receipts/' + orderTxid)
  const guest = await openTable(390)
  try {
    await guest.route(app + '/api/beacon', route => route.fulfill({
      json: { ...vault, status: 'unavailable', snapshot: null, recent: [] },
    }))
    await guest.goto(app + '/#receipt/' + orderTxid)
    await guest.reload()
    const form = guest.locator('.casino-lookup')
    await form.getByText('Draw verified.', { exact: false }).waitFor()
    await button(form, 'View receipt').click()
    const card = receiptDetails(guest, orderTxid)
    await verifyDraw(card)
    const timeline = card.locator('.settlement-timeline')
    assert.equal(await timeline.getAttribute('data-settlement-txid'), receipt.txid)
    assert.equal(await timeline.locator('time').count(), 4)
    assert(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const changed = { ...receipt, txid: 'f'.repeat(64) }
    await guest.route(app + '/api/beacon/receipts/' + orderTxid, route => route.fulfill({
      json: { status: 'settled', receipt: changed },
    }))
    await button(form, 'Find receipt').click()
    await form.getByText('The report conflicts with the earlier receipt. Showing the saved receipt.', { exact: true }).waitFor()
    assert.equal(await timeline.getAttribute('data-settlement-txid'), receipt.txid)
    assert.equal(await card.getByText(changed.txid, { exact: true }).count(), 0)

    await guest.reload()
    await form.getByText('Draw verified.', { exact: false }).waitFor()
    await button(form, 'View receipt').click()
    await card.getByText(changed.txid, { exact: true }).waitFor()
    await button(card, 'Verify settlement').click()
    await card.getByText('The receipt does not match an indexed settlement.', { exact: true }).waitFor()
    assert.equal(await timeline.count(), 0)
    assert.equal(await guest.evaluate(() => localStorage.getItem('wallet_privkey')), null)
    console.log('Mobile guest verified a historical settlement without a pool snapshot and rejected a conflicting report before and after reload')
  } finally { await guest.close() }
}

async function independentPool() {
  const { lanes } = await api('lanes')
  const id = lanes.find(name => name !== 'primary')
  if (independentOnly) assert(id, 'Start the local server with a separate BEACON_LANES pool')
  if (!id) return
  assert.match(id, /^[a-z][a-z0-9-]{0,23}$/)
  const base = app + '/lanes/' + id
  const read = async path => {
    const response = await fetch(base + '/api/' + path, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
    assert(response.ok)
    return response.json()
  }
  const other = await read('beacon')
  assert.equal(other.descriptor?.network, 'regtest')
  assert.equal(other.descriptor.operatorUrl, operator)
  assert.notEqual(other.descriptor.controlAssetId, vault.descriptor.controlAssetId)
  assert.notEqual(other.descriptor.shareAssetId, vault.descriptor.shareAssetId)
  const original = (await api('beacon')).snapshot.outpoint
  const page = await openTable(390)
  try {
    for (const path of ['/api/beacon', '/api/network']) {
      await page.route(app + path, route => route.fulfill({ status: 503, json: { error: 'Pool is offline' } }))
    }
    await page.reload()
    const link = page.locator('[data-pool="' + id + '"]')
    await link.filter({ hasText: other.descriptor.beacon.admissionProof === 1 ? 'Ready' : 'Review' }).waitFor()
    if (other.descriptor.beacon.admissionProof === 1) {
      const review = page.locator('.live-pause a[href^="/lanes/"]')
      await review.waitFor()
      assert.equal(await review.getAttribute('href'), '/lanes/' + id + '/?game=slots')
      await review.click()
    } else await link.click()
    await page.waitForURL(base + (other.descriptor.beacon.admissionProof === 1 ? '/?game=slots' : '/'))
    const network = page.waitForResponse(base + '/api/network')
    await fund(page)
    assert.equal((await network).status(), 200)
    await wagerButton(page, 'Spin reels · 1,000 sats').click()
    const order = await settledWager(page)
    const result = await read('beacon/receipts/' + order)
    assert.equal(result.receipt.orderTxid, order)
    assert.equal(result.receipt.stakeSats, 1000)
    assert.deepEqual((await api('beacon')).snapshot.outpoint, original)
    const histories = await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('coinflip:wager-history:')))
    assert.equal(histories.length, 1)
    assert(histories[0].endsWith(':lane:' + id))
    await page.getByRole('link', { name: 'Liquidity pool', exact: true }).click()
    await page.waitForURL(base + '/pool')
    await page.locator('[data-pool="primary"]').filter({ hasText: 'Offline' }).waitFor()
    await page.reload()
    await page.getByText('Pool equity', { exact: true }).first().waitFor()
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const guest = await openTable(320)
    try {
      await guest.goto(base + '/#receipt/' + order)
      await guest.locator('.casino-lookup').getByText('Draw verified.', { exact: false }).waitFor()
      assert(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    } finally { await guest.close() }
    console.log('Verified funded play, share view and guest receipt in a separate pool with the main state and network endpoints offline')
  } finally { await page.close() }
  if (other.descriptor.beacon.admissionProof === 1) await continueInAnotherPool(id, read)
}

async function continueInAnotherPool(id, read) {
  const page = await openTable(390)
  let next
  const journal = () => page.evaluate(() => Object.keys(localStorage)
    .filter(key => /^coinflip:beacon-order:v1:regtest:[a-f0-9]{64}(:lane:[a-z][a-z0-9-]*)?$/.test(key))
    .map(key => JSON.parse(localStorage.getItem(key)).stage.arkTxid))
  const action = 'Spin reels · 1,000 sats'
  try {
    await fund(page)
    await page.locator('[data-pool="' + id + '"]').filter({ hasText: 'Ready' }).waitFor()
    const review = page.locator('.wager-tracking a[data-review-pool]')
    assert.equal(await review.count(), 0)
    const lookup = await holdMainWagerLookup(page)
    let heldOrder
    try {
      const start = performance.now()
      await wagerButton(page, action).click()
      await review.waitFor({ timeout: 15_000 })
      const ready = performance.now()
      heldOrder = await Promise.race([lookup.found, wait(2_000)])
      assert.match(heldOrder, /^[a-f0-9]{64}$/)
      assert.equal(await review.getAttribute('href'), '/lanes/' + id + '/?game=slots')
      assert.equal(await review.getAttribute('target'), '_blank')
      assert(await page.locator('.game-wager .casino-primary').isDisabled())
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      if (process.env.ARCADE_CAPTURE) await page.screenshot({ path: process.env.ARCADE_CAPTURE + '-tracking.png' })
      await page.setViewportSize({ width: 320, height: 760 })
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      const [opened] = await Promise.all([
        page.context().waitForEvent('page', { timeout: 4_000 }),
        review.click({ timeout: 4_000 }),
      ])
      next = opened
      next.on('pageerror', error => errors.push(error.message))
      assert.deepEqual(await journal(), [heldOrder])
      assert.equal(new URL(page.url()).pathname, '/')
      await next.waitForURL(app + '/lanes/' + id + '/?game=slots')
      await next.getByRole('heading', { name: 'Triple Spin', exact: true }).waitFor()
      await button(next, 'Live').click()
      await prepareWager(next, action)
      assert.equal(await next.locator('.arcade-stage.is-drawing').count(), 0)
      assert.deepEqual(await journal(), [heldOrder])
      assert(await next.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

      await wagerButton(next, action).click()
      await button(next.locator('.wager-tracking'), 'Copy wager ID').waitFor({ timeout: 5000 })
      assert(await button(page.locator('.wager-tracking'), 'Copy wager ID').isVisible())
      const orders = await journal()
      assert(orders.includes(heldOrder))
      assert.equal(new Set(orders).size, 2)
      console.log('Both pools have distinct funded wagers while the Main receipt read is held',
        { reviewLinkMs: Math.round(ready - start), bothFundedMs: Math.round(performance.now() - start) })
    } finally {
      await lookup.release()
    }
    const [mainOrder, nextOrder] = await Promise.all([settledWager(page, heldOrder), settledWager(next)])
    assert.equal(mainOrder, heldOrder)
    assert.notEqual(nextOrder, mainOrder)
    const [mainReceipt, nextReceipt] = await Promise.all([
      api('beacon/receipts/' + mainOrder), read('beacon/receipts/' + nextOrder),
    ])
    assert.equal(mainReceipt.receipt.orderTxid, mainOrder)
    assert.equal(nextReceipt.receipt.orderTxid, nextOrder)
    assert.equal(mainReceipt.receipt.stakeSats, 1000)
    assert.equal(nextReceipt.receipt.stakeSats, 1000)
    assert.deepEqual(await journal(), [])
    const histories = await page.evaluate(() => Object.fromEntries(Object.keys(localStorage)
      .filter(key => key.startsWith('coinflip:wager-history:v1:'))
      .map(key => [key, JSON.parse(localStorage.getItem(key))])))
    const keys = Object.keys(histories)
    const mainHistory = keys.find(key => !key.includes(':lane:'))
    const nextHistory = keys.find(key => key.endsWith(':lane:' + id))
    assert.equal(keys.length, 2)
    assert.deepEqual(histories[mainHistory], [mainOrder])
    assert.deepEqual(histories[nextHistory], [nextOrder])
    console.log('Verified mobile play in another pool while the original tab kept its wager, with distinct settlements and histories')
  } finally {
    await next?.close()
    await page.close()
  }
}

async function playVariants() {
  const page = await openTable(390)
  try {
    await fund(page)
    for (const [label, action, preset, wins, start] of [
      ['Slots', 'Spin reels', 2, 40, 0],
      ['Wheel', 'Spin wheel', 1, 16, 7],
      ['Lottery', 'Draw a ball', 3, 16, 62],
    ]) {
      await button(page, label).click()
      await page.locator('.coverage-options button').nth(preset).click()
      if (label === 'Wheel') await button(page.locator('.pockets'), '8').click()
      if (label === 'Lottery') await page.getByLabel('Starting ball').selectOption({ label: '63' })
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await wagerButton(page, action + ' · 1,000 sats').click()
      const id = await settledWager(page)
      const { receipt } = await api('beacon/receipts/' + id)
      const pick = { game: label.toLowerCase(), wins, start }
      assert.equal(receipt.code, variantCode(pick))
      assert.deepEqual(ticketVariant(receipt.code, receipt.ticketHex), pick)
      const gross = quoteBeaconBet(1000, receipt.code, receipt.edgeBps).payoutSats
      assert.equal(receipt.payoutSats, winsBeaconBet(receipt.code, receipt.roll) ? gross : 0)
      assert((await receiptDetails(page, id).locator('summary').innerText()).includes(label))
      console.log('Verified', label, 'variant', wins, 'of 64, order', id)
    }
    await button(page, 'Open wallet').click()
    const drawer = page.getByRole('dialog', { name: 'Wallet' })
    await button(drawer, 'Activity').click()
    for (const name of ['Slots', 'Wheel', 'Lottery']) {
      await drawer.getByText(name + ' wager', { exact: true }).waitFor()
    }
  } finally { await page.close() }
}

async function directGame() {
  assert.equal(vault.descriptor.beacon.directAdmission, 1)
  const page = await openTable(390)
  await fund(page)
  let submissions = 0, id
  await page.route('**/api/beacon/direct', async route => {
    submissions++
    id = route.request().postDataJSON().txid
    // Drop the reply after the relay forwards the signed spend. Recovery
    // must use the indexed result and must never fund a second ticket.
    const response = await route.fetch()
    console.log('Direct relay returned', response.status(), id)
    await route.abort().catch(() => {})
  })
  await button(page, 'Spin reels · 1,000 sats').click()
  const verified = await settledWager(page)
  assert.equal(submissions, 1)
  assert.equal(id, verified)
  const { receipt } = await api('beacon/receipts/' + id)
  assert.equal(receipt.orderTxid, id)
  assert.equal(receipt.stakeSats, 1000)
  assert.equal(receipt.drand, 'evmnet')
  assert.equal(await receiptDetails(page, id).locator('.settlement-timeline').getAttribute('data-settlement-txid'), receipt.txid)
  await button(page, 'Open wallet').click()
  const drawer = page.getByRole('dialog', { name: 'Wallet' })
  await button(drawer, 'Activity').click()
  await drawer.getByText('Slots wager', { exact: true }).waitFor()
  console.log('Direct wager verified after a lost response. One charge and one wallet entry.', id)
}

async function fullArcade() {
  await independentPool()
  for (const width of [320, 390, 1440]) await practice(width)
  await settlementNotice()
  const page = await openTable(1440)
  await fund(page)
  const order = await play(page)
  await liquidity(page, order)
  await guestSettlement(order)
  await recoverAfterReload(page, order)
  await watchWagerAfterReload(page)
  await playVariants()
}

try {
  if (directOnly) await directGame()
  else if (process.argv.includes('--variants')) await playVariants()
  else if (independentOnly) {
    await independentPool()
    await settlementNotice()
  }
  else if (liquidityOnly) {
    const page = await openTable(1440)
    await fund(page)
    await liquidity(page)
  } else await fullArcade()
  assert.deepEqual(errors, [])
} finally { await browser.close() }

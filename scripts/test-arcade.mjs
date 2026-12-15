import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { stack, checkProject, prepareBoarding, regtestCommand } from './beacon-regtest.mjs'
import { chromium } from 'playwright-core'
import { parseArgs } from 'node:util'
import { ticketVariant, variantCode, winsBeaconBet, quoteBeaconBet } from 'arkade-coinflip/beacon-market'
import { playVerifiedPractice } from './test-arcade-draws.mjs'

const port = Number(process.env.COINFLIP_BEACON_PORT || 49113)
assert(Number.isInteger(port) && port > 0 && port < 65536)
const { values } = parseArgs({ options: { variants: { type: 'boolean' } } })
const app = 'http://127.0.0.1:' + port
const operator = stack.ark
const liquidityOnly = process.env.COINFLIP_BEACON_LIQUIDITY_ONLY === '1'
const games = [
  ['Slots', 'Spin reels', 80], ['Dice', 'Roll dice', 72], ['Wheel', 'Spin wheel', 15],
  ['Rocket', 'Launch rocket', 255], ['Lottery', 'Draw a ball', 80], ['Coinflip', 'Place wager', 0],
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
assert.equal(vault.descriptor.beacon.elasticDirect, 1)
assert.equal(vault.descriptor.beacon.drand, 'evmnet')
assert.equal(vault.games.length, 4)
const controls = new Set(vault.games.map(game => game.descriptor.controlAssetId))
assert.equal(controls.size, 4)
assert(!controls.has(vault.descriptor.controlAssetId))
for (const { descriptor } of vault.games) {
  assert.equal(descriptor.shareAssetId, vault.descriptor.shareAssetId)
  assert.equal(descriptor.bootstrapTxid, vault.descriptor.bootstrapTxid)
}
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
  await page.getByRole('heading', { name: 'How it works', exact: true }).waitFor()
  await page.locator('#contracts .vaults > div').nth(3).waitFor()
  assert(await page.evaluate(() => document.documentElement.scrollWidth) <= width, 'Pool rules overflow')
  await page.close()
  console.log('Practice draws verified and pool rules passed at', width, 'px')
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
  prepareBoarding(info)
  const delayed = process.env.COINFLIP_TEST_UNCONFIRMED === '1'
  if (delayed) {
    regtestCommand('faucet', uri.pathname, '0.001')
    await page.getByText(/waiting for confirmation before they can be settled/).waitFor({ timeout: 60_000 })
    assert.equal(await button(page, 'Settle Into Ark').count(), 0)
    console.log('Unconfirmed deposit visible before mining')
    regtestCommand('mine', '1')
  } else regtestCommand('faucet', uri.pathname, '0.001', '--confirm')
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
async function prepareWager(page, action) {
  await page.locator('.draw-source').filter({ hasText: 'drand evmnet' }).waitFor().catch(async error => {
    const source = await page.locator('.draw-source').textContent()
    const livePressed = await button(page, 'Live').getAttribute('aria-pressed')
    const alerts = await page.locator('.game-wager [role=alert], .game-wager [role=status]').allTextContents()
    throw new Error('Expected live play, saw ' + source + ' (Live pressed: ' + livePressed + '). ' + alerts.join(' '), { cause: error })
  })
  await page.getByLabel('Stake', { exact: true }).fill('1000')
  await button(page, 'Renew wallet coins first').or(button(page, action)).waitFor()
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
async function playWhileConfirming(page, place) {
  const gate = Promise.withResolvers()
  const path = operator + '/v1/indexer/vtxos?*'
  let txid, delayed = false
  const submitted = request => {
    if (request.url() === app + '/api/beacon/direct') txid = request.postDataJSON().txid
  }
  // Hold only the browser's successor lookup. The server still settles the original wager.
  const pause = async route => {
    const points = new URL(route.request().url()).searchParams.getAll('outpoints')
    if (txid && points.includes(txid + ':0')) {
      delayed = true
      await gate.promise
    }
    await route.continue()
  }
  page.on('request', submitted)
  await page.route(path, pause)
  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await place.click()
    const reel = page.locator('.arcade-reel-strip').first()
    const spin = await reel.evaluateHandle(el => el.getAnimations()[0])
    await page.locator('.arcade-stage.is-waiting').waitFor({ timeout: 15_000 })
    assert(await spin.evaluate(animation => animation.playState === 'running' &&
      document.querySelector('.arcade-reel-strip').getAnimations().includes(animation)), 'Slot motion stopped during confirmation')
    await spin.dispose()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.locator('.arcade-reel-pending').first().waitFor()
    await button(page, 'Dice').click()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByLabel('Stake', { exact: true }).fill('5')
    await playVerifiedPractice(page, 'Roll dice')
    assert(delayed, 'The browser never requested the Direct successor')
    assert.match(await page.locator('.live-ticket').innerText(), /Live Slots · 1,000 sats/)
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  } finally {
    gate.resolve()
    page.off('request', submitted)
    await page.unroute(path, pause)
  }
  const demo = await page.locator('.casino-result').innerText()
  await button(page, 'View result').waitFor({ timeout: 90_000 })
  assert.equal(await page.locator('.casino-result').innerText(), demo)
  assert.equal(await page.getByLabel('Stake', { exact: true }).inputValue(), '5')
  await button(page, 'View result').click()
  assert.equal(await page.getByLabel('Stake', { exact: true }).inputValue(), '1000')
  await page.setViewportSize({ width: 1440, height: 900 })
}
async function play(page) {
  const orders = new Set(), routed = new Set()
  for (const [game, action, code] of games) {
    await button(page, game).click()
    if (game === 'Dice') await button(page, '7.92×').click()
    if (game === 'Rocket') await page.getByRole('slider').press('End')
    if (game === 'Wheel') {
      await page.locator('.coverage-options button').first().click()
      await button(page.locator('.pockets'), '8').click()
    }
    if (game === 'Lottery') await page.getByLabel('Starting ball').selectOption({ label: '64' })
    const place = button(page, game === 'Coinflip' ? action : action + ' · 1,000 sats')
    const [route, submitted] = await Promise.all([
      page.waitForResponse(app + '/api/beacon/route'),
      page.waitForRequest(app + '/api/beacon/direct'),
      game === 'Slots' ? playWhileConfirming(page, place) : place.click(),
    ])
    const { txid, controlAssetId } = submitted.postDataJSON()
    assert.equal((await route.json()).controlAssetId, controlAssetId)
    assert(controls.has(controlAssetId))
    routed.add(controlAssetId)
    assert.equal(await settledWager(page, txid), txid)
    assert(!orders.has(txid))
    orders.add(txid)
    const { receipt, receiptVault } = await api('beacon/receipts/' + txid)
    assert.equal(receiptVault.controlAssetId, controlAssetId)
    assert.equal(receipt.code, code)
    assert.equal(receipt.stakeSats, 1000)
    assert.equal(receipt.drand, 'evmnet')
    console.log(game, txid, 'evmnet round', receipt.round, 'payout', receipt.payoutSats, 'sats')
  }
  assert(routed.size > 1, 'Expected wagers to rotate across funded vaults')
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
  const hero = page.locator('.casino-pool-hero > p').filter({ hasText: /sats/ })
  const nav = () => amount(hero)
  const quote = page.locator('.casino-quote dd').last()
  const held = async () => shareUnits(await page.locator('.casino-position-stats dd').first().innerText())
  const performance = page.getByRole('region', { name: 'Pool performance', exact: true })
  const fee = (sats, bps) => (sats * BigInt(bps) + 9999n) / 10000n
  const accounting = async (equity, previousHead) => {
    let failure
    const deadline = Date.now() + 60_000
    do {
      try {
        const { snapshot, games } = await api('beacon')
        const combined = games.reduce((sum, game) => sum + BigInt(game.snapshot.navSats), BigInt(snapshot.navSats))
        assert.equal(combined, BigInt(equity))
        assert.equal(BigInt(await nav()), combined)
        assert.notEqual(snapshot.outpoint.txid, previousHead)
        const activity = await api('beacon/activity')
        assert.equal(activity.head, snapshot.outpoint.txid)
        assert.deepEqual(activity.gameHeads, games.map(game => game.snapshot.outpoint.txid))
        assert.equal(activity.equitySats, String(equity))
        assert.equal(activity.supply, snapshot.supply)
        for (const field of ['initialSats', 'depositsSats', 'withdrawalsSats', 'feesSats', 'stakedSats', 'paidSats', 'gamePnlSats', 'lockedStakeSats']) {
          assert.match(activity[field], /^-?\d+$/, field)
        }
        assert.equal(BigInt(activity.stakedSats) - BigInt(activity.paidSats), BigInt(activity.gamePnlSats))
        assert.equal(BigInt(activity.initialSats) + BigInt(activity.depositsSats) - BigInt(activity.withdrawalsSats) +
          BigInt(activity.gamePnlSats), BigInt(equity))
        assert.equal(activity.lockedStakeSats, '0')
        return { activity, snapshot }
      } catch (error) {
        failure = error
        await wait(500)
      }
    } while (Date.now() < deadline)
    throw new Error('Public activity did not catch up to the vault', { cause: failure })
  }
  const current = async (previous, kind, sats, fees) => {
    const expected = BigInt(previous.activity.equitySats) + (kind === 'deposit' ? sats : -sats)
    const next = await accounting(expected, previous.activity.head)
    const txid = await page.locator('.casino-transaction code').innerText()
    const before = previous.activity
    const after = next.activity
    const field = kind === 'deposit' ? 'depositsSats' : 'withdrawalsSats'
    assert.equal(BigInt(after[field]) - BigInt(before[field]), sats)
    assert.equal(BigInt(after.feesSats) - BigInt(before.feesSats), fees)
    assert.equal(after.initialSats, before.initialSats)
    assert.equal(after.gamePnlSats, before.gamePnlSats)
    const event = after.events.find(event => event.txid === txid)
    assert.equal(event?.kind, kind)
    assert.equal(event.amountSats, String(sats))
    assert.equal(event.feeSats, String(fees))
    const row = performance.locator('summary').filter({ hasText: kind === 'deposit' ? 'Deposit' : 'Withdrawal paid' })
      .filter({ hasText: txid.slice(0, 8) })
    await row.waitFor({ timeout: 15_000 })
    await row.click()
    assert.equal(await row.locator('..').locator('code').innerText(), txid)
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Pool performance overflows')
    return next
  }
  let latest = await accounting(await nav())
  const deposit = async sats => {
    await button(page, 'Deposit').click({ timeout: 60_000 })
    await page.getByLabel('Amount to deposit').fill(String(sats))
    await button(page, 'Review deposit').click()
    const shares = shareUnits(await quote.innerText())
    await button(page, 'Confirm deposit').click()
    await page.getByText('Deposit complete', { exact: true }).waitFor({ timeout: 90_000 })
    latest = await current(latest, 'deposit', BigInt(sats), fee(BigInt(sats), vault.descriptor.beacon.depositFeeBps))
    return shares
  }
  const larger = await deposit(20_000)
  const smaller = await deposit(10_000)
  assert(larger > smaller && smaller > 0n)
  assert.equal(await held(), larger + smaller)
  await page.getByText('2 redeemable lots', { exact: false }).waitFor()

  async function checkPosition(lotShares, deposits) {
    let supply = BigInt(latest.snapshot.supply), equity = BigInt(latest.activity.equitySats), net = 0n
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
      await button(drawer, 'Pool').click()
      const position = drawer.locator('[data-position="elastic"]')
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
    const lastPayout = Number(latest.activity.events.find(event => event.kind === 'withdrawal').amountSats)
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
    await region.locator('summary').filter({ hasText: latest.activity.events.find(event => event.kind === 'withdrawal').txid.slice(0, 8) }).waitFor()
    assert.equal(await amount(guest.locator('.casino-pool-hero > p')), await nav())
    await guest.locator('.schedules > summary').click()
    const renewal = guest.locator('.vault-renewal').first()
    await renewal.locator('summary').click()
    const { snapshot, renewalWatch } = await api('beacon')
    assert.equal(await renewal.locator('code').innerText(), snapshot.outpoint.txid + ':' + snapshot.outpoint.vout)
    const expiry = snapshot.expiresAt
    const opens = expiry - Math.max(7200, snapshot.recoveryMarginSeconds + 4800) * 1000
    const times = [expiry, opens, opens + 600_000]
    // Executor gets a second ten-minute handoff window before the keeper takes priority.
    if (renewalWatch?.status !== 'keeper-only') times.push(opens + 1_200_000)
    assert.deepEqual(await renewal.locator('time').evaluateAll(nodes => nodes.map(node => node.dateTime)),
      times.map(ms => new Date(ms).toISOString()))
    await region.getByRole('button', { name: 'Check with Arkade', exact: true }).click()
    await region.getByText('Matches the Arkade index', { exact: true }).waitFor({ timeout: 35000 })
    assert(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Guest pool view overflows')
  } finally { await guest.close() }
  console.log('Two LP deposits and individual redemptions verified in public pool activity at 390 and 1440 px')
}
async function guestSettlement(orderTxid) {
  const { receipt, receiptVault } = await api('beacon/receipts/' + orderTxid)
  const guest = await openTable(390)
  try {
    await guest.route(app + '/api/beacon', route => route.fulfill({
      json: { ...vault, status: 'unavailable', snapshot: null, games: [], recent: [] },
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
      json: { status: 'settled', receipt: changed, receiptVault },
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

async function playVariants() {
  const page = await openTable(390)
  try {
    await fund(page)
    for (const [label, action, preset, wins, start] of [
      ['Slots', 'Spin reels', 2, 40, 0],
      ['Wheel', 'Spin wheel', 2, 32, 7],
      ['Lottery', 'Draw a ball', 2, 8, 62],
    ]) {
      await button(page, label).click()
      await page.locator('.coverage-options button').nth(preset).click()
      if (label === 'Wheel') await button(page.locator('.pockets'), '8').click()
      if (label === 'Lottery') await page.getByLabel('Starting ball').selectOption({ label: '63' })
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      const [submitted] = await Promise.all([
        page.waitForRequest(app + '/api/beacon/direct'),
        button(page, action + ' · 1,000 sats').click(),
      ])
      // Earlier receipts can remain open when the player switches games.
      const id = await settledWager(page, submitted.postDataJSON().txid)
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
  await page.close()
  console.log('Direct wager verified after a lost response. One charge and one wallet entry.', id)
}

async function fullArcade() {
  for (const width of [320, 390, 1440]) await practice(width)
  const page = await openTable(1440)
  await fund(page)
  const order = await play(page)
  await liquidity(page, order)
  await page.close()
  await guestSettlement(order)
  await directGame()
  await playVariants()
}

try {
  if (values.variants) await playVariants()
  else if (liquidityOnly) {
    const page = await openTable(1440)
    await fund(page)
    await liquidity(page)
  } else await fullArcade()
  assert.deepEqual(errors, [])
} finally { await browser.close() }

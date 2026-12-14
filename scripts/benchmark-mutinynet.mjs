import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { assertVaultActivityTotals } from '@arkade-os/spellbook/token-vault'
import { QUICKNET, QUICKNET_RELAYS } from '@arkade-os/spellbook/quicknet-clock'
import { EVMNET, EVMNET_RELAYS } from '@arkade-os/spellbook/evmnet-clock'
import { inspectLiveWager } from './inspect-live-wager.mjs'
import { observePublicReads } from './public-read.mjs'
import { mutinynet, mutinynetApp as app, mutinynetBeaconPath, poolVaults } from './mutinynet-pools.mjs'

const statePath = mutinynetBeaconPath(mutinynet.defaultPool)
const stateUrl = app + statePath
const activityUrl = stateUrl + '/activity'
const order = process.env.COINFLIP_BENCH_ORDER?.trim()
assert(!order || /^[a-f0-9]{64}$/i.test(order), 'COINFLIP_BENCH_ORDER must be a wager transaction ID')
const timeout = 15000
const equity = '.casino-pool-hero > p'
const activity = '.pool-performance .performance-result'
const notice = '.casino-lookup > .casino-message[role=status]'
const noOverflow = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)

function drawSource(wager) {
  return wager.drand === 'evmnet'
    ? { name: 'evmnet', chainHash: EVMNET.chainHash, relays: EVMNET_RELAYS }
    : { name: 'Quicknet', chainHash: QUICKNET.chainHash, relays: QUICKNET_RELAYS }
}

function installMeasurements(direct) {
  window.observeTargets = (selectors, start, proofSelector) => {
    const times = window.benchmarkTimes = {}
    window.proofReadyMs = null
    window.proofObserver?.disconnect()
    if (proofSelector) {
      window.proofObserver = new MutationObserver(() => {
        if (document.querySelector(proofSelector)?.getClientRects().length) {
          window.proofReadyMs = Math.round(performance.now() - start)
          window.proofObserver.disconnect()
        }
      })
      window.proofObserver.observe(document, { subtree: true, childList: true, attributes: true })
    }
    const observer = new MutationObserver(() => {
      for (const [label, selector] of Object.entries(selectors)) {
        if (times[label] === undefined && document.querySelector(selector)?.getClientRects().length) {
          times[label] = Math.round(performance.now() - start)
        }
      }
      if (Object.keys(times).length === Object.keys(selectors).length) observer.disconnect()
    })
    observer.observe(document, { subtree: true, childList: true, characterData: true })
  }
  if (direct) window.observeTargets(direct, 0)
}

async function clickUntil(page, action, targets, mobile, proofSelector) {
  await action.evaluate((el, args) => el.addEventListener('click',
    () => window.observeTargets(args.targets, performance.now(), args.proofSelector),
    { capture: true, once: true }), { targets, proofSelector })
  await (mobile ? action.tap() : action.click())
  await page.waitForFunction(count => Object.keys(window.benchmarkTimes ?? {}).length === count,
    Object.keys(targets).length, { timeout })
  return page.evaluate(() => window.benchmarkTimes)
}

const resourceMs = (page, url) => page.evaluate(resource => {
  const entry = performance.getEntriesByName(resource, 'resource').at(-1)
  return entry ? Math.round(entry.duration) : null
}, url)

async function timedIndexCheck(panel, first, again, mobile) {
  const button = panel.getByRole('button', { name: first, exact: true })
  await panel.evaluate(el => el.addEventListener('click', () => {
    const start = performance.now()
    const observer = new MutationObserver(() => {
      const status = el.dataset.indexStatus
      if (status === 'ready' || status === 'checking') return
      el.indexMeasurement = { status, elapsed: Math.round(performance.now() - start) }
      observer.disconnect()
    })
    observer.observe(el, { attributes: true, attributeFilter: ['data-index-status'] })
  }, { capture: true, once: true }))
  await (mobile ? button.tap({ timeout }) : button.click({ timeout }))
  await panel.getByRole('button', { name: again, exact: true }).waitFor({ timeout: 35000 })
  const result = await panel.evaluate(el => el.indexMeasurement)
  assert(result && result.status === await panel.getAttribute('data-index-status'), 'Index check changed while measuring')
  assert(['verified', 'changed', 'unavailable'].includes(result.status), 'Claim differs from Arkade')
  return result
}

async function checkRenewal(section, wager) {
  const panel = section.locator('.vault-renewal[data-txid="' + wager.headTxid + '"]')
  await panel.locator('summary').click({ timeout })
  assert.equal(await panel.locator('code').innerText(), wager.headTxid + ':' + (wager.indexedHead?.vout ?? 0))
  const times = await panel.locator('time').evaluateAll(nodes => nodes.map(node => node.dateTime))
  const { expiresAt, opensAt, fallbackAt } = wager.renewal
  const watch = await panel.getAttribute('data-watch')
  const expected = [expiresAt, opensAt, fallbackAt]
  if (watch !== 'keeper-only') expected.push(fallbackAt + 600_000)
  assert.deepEqual(times, expected.map(ms => new Date(ms).toISOString()))
  assert(['keeper-only', 'checking', 'registered', 'retrying', 'stale'].includes(watch), 'Missing public renewal watch result')
  return { renewalChecked: true, renewalWatch: watch }
}

async function readReceipt(page, wager, mobile) {
  const { orderTxid } = wager
  await page.getByText('Find a receipt by transaction ID', { exact: true }).click()
  await page.locator('#wager-lookup').fill(orderTxid)
  const url = stateUrl + '/receipts/' + orderTxid
  const [reply, times] = await Promise.all([
    page.waitForResponse(response => response.url() === url, { timeout }),
    clickUntil(page, page.getByRole('button', { name: 'Find receipt', exact: true }), { receiptMs: notice }, mobile,
      `.casino-lookup .timeline-proof a[href$="/public/${wager.round}"]`),
  ])
  assert(reply.ok(), 'Public receipt API failed')
  const { status, admission, receipt, timeline } = await reply.json()
  let browserProof, ticketCheck, ticketCheckMs, renewal
  assert(['pending', 'refunded', 'settled'].includes(status), 'Invalid public receipt status')
  if (wager.status !== 'pending') assert.equal(status, wager.status, 'Receipt API disagrees with indexed status')
  const message = await page.locator(notice).innerText()
  if (status === 'settled') {
    assert.equal(receipt.orderTxid, orderTxid)
    assert.equal(receipt.drand, wager.drand)
    assert.match(message, /Draw verified/i)
    if (wager.settlementTxid) {
      assert.equal(receipt.txid, wager.settlementTxid)
      await page.locator('.casino-lookup').getByRole('button', { name: 'View receipt' }).click({ timeout })
      const card = page.locator('.casino-receipts details[open]').filter({
        has: page.locator('code').filter({ hasText: new RegExp('^' + orderTxid + '$') }),
      })
      await card.getByRole('button', { name: 'Verify settlement' }).click({ timeout })
      const replay = card.locator('.settlement-timeline')
      await replay.waitFor({ timeout: 35000 })
      assert.equal(await replay.getAttribute('data-settlement-txid'), wager.settlementTxid)
      const displayed = await replay.locator('time').evaluateAll(nodes => nodes.map(node => node.dateTime))
      const indexed = [wager.orderedAt, wager.admittedAt, wager.drawAt, wager.settledAt].filter(t => t !== null)
      assert.deepEqual(displayed, indexed.map(t => new Date(t * 1000).toISOString()))
      browserProof = 'Settlement verified'
      ticketCheck = 'verified'
    }
  } else if (status === 'refunded') {
    assert.match(message, /refund was reported/i)
  } else if (admission) {
    assert.equal(admission.orderTxid, orderTxid)
    assert.equal(admission.drand, wager.drand, 'Admission differs at drand')
    for (const field of ['round', 'stakeSats', 'slot', 'code']) {
      if (wager[field] !== undefined) assert.equal(admission[field], wager[field], 'Admission differs at ' + field)
    }
    assert(message.includes('Awaiting settlement') && message.includes('reported by the pool'))
    assert(message.includes(admission.stakeSats.toLocaleString('en-US') + ' sats'))
    assert(message.includes('Round ' + admission.round.toLocaleString('en-US')))
    assert(!('payoutSats' in admission || 'roll' in admission), 'Pending wager exposed an outcome')
    if (timeline) {
      for (const field of ['orderedAt', 'admittedAt']) {
        assert.equal(timeline[field], wager[field], 'Receipt timestamp differs at ' + field)
      }
      const card = page.locator('.casino-lookup .wager-timeline')
      await card.waitFor({ timeout })
      const displayed = await card.locator('time').evaluateAll(nodes => nodes.map(node => node.dateTime))
      const indexed = [wager.orderedAt, wager.admittedAt, wager.drawAt].filter(t => t !== null)
      assert.deepEqual(displayed, indexed.map(t => new Date(t * 1000).toISOString()))
      if (Date.now() >= wager.drawAt * 1000) {
        const { name, relays, chainHash } = drawSource(wager)
        const label = card.getByText(new RegExp(`^${name} proof (verified|unavailable)$`))
        await label.waitFor({ timeout })
        browserProof = await label.innerText()
        if (browserProof === `${name} proof verified`) {
          const proof = await card.getByRole('link', { name: /View proof/ }).getAttribute('href')
          assert.equal(proof, relays[0] + '/' + chainHash + '/public/' + wager.round)
        }
      } else browserProof = 'scheduled'
      if (timeline.headTxid === wager.headTxid && wager.renewal?.kind === 'time') {
        renewal = await checkRenewal(page.locator('.casino-lookup'), wager)
        const check = page.locator('.ticket-check')
        const result = await timedIndexCheck(check, 'Check wager with Arkade', 'Check wager again', mobile)
        ticketCheck = result.status
        ticketCheckMs = result.elapsed
      }
    }
  } else {
    assert.equal(wager.round, undefined, 'Receipt API omitted independently verified admission')
    assert.match(message, /No settled receipt is indexed/i)
  }
  assert(await noOverflow(page), 'Receipt lookup overflows')
  const proofReadyMs = await page.evaluate(() => window.proofReadyMs)
  return { status, ...times, proofReadyMs, receiptApiMs: await resourceMs(page, url), message, browserProof, ...renewal, ticketCheck, ticketCheckMs }
}

async function readPool(page, mobile, wager) {
  const requests = []
  const capture = response => {
    if (response.url() === activityUrl && response.ok()) {
      requests.push(response.json().catch(() => undefined))
    }
  }
  page.on('response', capture)
  try {
    const times = await clickUntil(page, page.getByRole('link', { name: 'Liquidity pool', exact: true }),
      { poolReadyMs: equity, historyReadyMs: activity }, mobile,
      `.batch-proof[data-round="${wager.round}"] a[href$="/public/${wager.round}"]`)
    const snapshot = await page.evaluate(({ equity, activity }) => {
      const first = document.querySelector('.pool-performance details')
      return {
        head: first?.querySelector('code')?.textContent,
        vaultHeads: [...document.querySelectorAll('.casino-pool-overview .vault-renewal')].map(el => el.dataset.txid),
        equity: document.querySelector(equity)?.textContent,
        label: document.querySelector('.casino-tag')?.textContent?.trim(),
        historyVisible: !!document.querySelector(activity)?.getClientRects().length,
      }
    }, { equity, activity })
    const ledgers = await Promise.all(requests)
    const ledger = ledgers.find(value => value && value.head === snapshot.head &&
      (value.siblingHead === undefined || value.siblingHead === snapshot.vaultHeads[1]))
    if (ledger && snapshot.historyVisible) {
      const nav = BigInt(snapshot.equity.replace(/\D/g, ''))
      if (ledger.siblingHead !== undefined) assert.equal(ledger.equitySats, String(nav), 'Shared pool equity differs')
      const amounts = Object.entries(ledger).filter(([key]) => key.endsWith('Sats'))
      assertVaultActivityTotals(Object.fromEntries(amounts.map(([key, value]) => [key, BigInt(value)])), nav)
    }
    let batch
    const currentWager = ledger && [ledger.head, ledger.siblingHead].includes(wager.headTxid) && wager.status === 'pending'
    if (currentWager) {
      const stake = BigInt(wager.indexedHead?.lockedStakeSats ?? ledger.lockedStakeSats)
      const committedEquity = wager.indexedHead?.navSats ?? snapshot.equity.replace(/\D/g, '')
      const amountLabel = value => BigInt(value).toLocaleString('en-US') + ' sats'
      const card = page.locator('.live-draw').filter({
        has: page.locator('.batch-proof[data-round="' + wager.round + '"]'),
      }).filter({
        has: page.locator('.batch-commitment strong').filter({ hasText: new RegExp('^' + amountLabel(committedEquity) + ' of pool equity$') }),
      }).filter({
        has: page.locator('.batch-totals dd').filter({ hasText: new RegExp('^' + amountLabel(stake) + '$') }),
      }).first()
      const proof = card.locator('.batch-proof')
      await proof.waitFor({ timeout })
      const amounts = await card.locator('.batch-totals dd').allTextContents()
      assert.equal(amounts.length, 3, 'Missing public stakes and potential payouts')
      const [stakes, payouts, loss] = amounts.map(value => BigInt(value.replace(/\D/g, '')))
      assert.equal(stakes, stake, 'Live draw differs from the indexed vault')
      assert.equal(loss, payouts - stakes, 'Pool loss must exclude player stakes')
      let browserProof = 'scheduled'
      if (Date.now() >= wager.drawAt * 1000) {
        const label = proof.locator('strong')
        await label.waitFor({ timeout })
        browserProof = await label.innerText()
      }
      const commitment = await card.locator('.batch-commitment strong').innerText({ timeout })
      const committedEquitySats = String(BigInt(commitment.replace(/\D/g, '')))
      assert.equal(committedEquitySats, String(BigInt(committedEquity)), 'Commitment differs from vault equity')
      batch = { round: wager.round, browserProof, committedEquitySats, maxPayoutSats: String(payouts), maxLossSats: String(loss) }
    }
    const renewal = currentWager && wager.renewal?.kind === 'time'
      ? await checkRenewal(page.locator('.casino-pool-overview'), wager) : undefined
    let indexCheck, indexCheckMs
    if (ledger && snapshot.historyVisible) {
      const check = page.locator('.pool-index-check')
      const result = await timedIndexCheck(check, 'Check with Arkade', 'Check again', mobile)
      indexCheck = result.status
      indexCheckMs = result.elapsed
    }
    assert(await noOverflow(page), 'Liquidity pool overflows')
    return {
      ...times,
      proofReadyMs: await page.evaluate(() => window.proofReadyMs),
      activityMs: await resourceMs(page, activityUrl),
      equity: snapshot.equity?.trim(),
      label: snapshot.label,
      activityReconciled: !!ledger && snapshot.historyVisible,
      indexCheck, indexCheckMs, ...renewal,
      gamePnlSats: ledger?.gamePnlSats,
      lockedStakeSats: ledger?.lockedStakeSats,
      batch,
      events: ledger?.events.length,
    }
  } finally { page.off('response', capture) }
}

async function directVisit(context, mobile, errors, wager, pool) {
  const targets = pool ? { equityMs: equity, historyMs: activity } : { receiptMs: notice }
  const page = await guestPage(context, mobile, errors, targets)
  const path = pool ? '/pool' : '/#receipt/' + wager.orderTxid
  const target = pool ? activityUrl : stateUrl + '/receipts/' + wager.orderTxid
  try {
    const [reply] = await Promise.all([
      page.waitForResponse(response => response.url() === target, { timeout }),
      page.goto(app + path, { waitUntil: 'domcontentloaded', timeout }),
    ])
    assert(reply.ok(), 'Direct link failed')
    const data = await reply.json()
    await page.waitForFunction(count => Object.keys(window.benchmarkTimes).length === count &&
      performance.getEntriesByName('first-contentful-paint').length > 0, pool ? 2 : 1, { timeout })
    if (pool) {
      const head = await page.locator('.pool-performance details code').first().textContent()
      assert.equal(head, data.head)
      if (data.siblingHead !== undefined) {
        const peer = page.locator('.casino-pool-overview .vault-renewal').nth(1)
        assert.equal(await peer.getAttribute('data-txid'), data.siblingHead)
        assert.equal(data.equitySats, (await page.locator(equity).innerText()).replace(/\D/g, ''))
      }
      assertVaultActivityTotals(Object.fromEntries(Object.entries(data).filter(([key]) => key.endsWith('Sats'))
        .map(([key, value]) => [key, BigInt(value)])), BigInt((await page.locator(equity).innerText()).replace(/\D/g, '')))
    } else {
      assert.equal(await page.locator('#wager-lookup').inputValue(), wager.orderTxid)
      const message = await page.locator(notice).innerText()
      if (data.admission) {
        assert.equal(data.admission.orderTxid, wager.orderTxid)
        assert(message.includes('Round ' + data.admission.round.toLocaleString('en-US')))
      } else if (data.receipt) {
        assert.equal(data.receipt.orderTxid, wager.orderTxid)
        assert.match(message, /Draw verified/i)
      } else assert.match(message, /refund was reported|No settled receipt is indexed/i)
    }
    assert(await noOverflow(page))
    return await page.evaluate(({ stateUrl, target }) => {
      const reads = url => performance.getEntriesByName(url, 'resource').map(e => ({
        startMs: Math.round(e.startTime), endMs: Math.round(e.responseEnd),
      }))
      return {
        ...window.benchmarkTimes, fcpMs: Math.round(performance.getEntriesByName('first-contentful-paint')[0].startTime),
        state: reads(stateUrl), target: reads(target),
      }
    }, { stateUrl, target })
  } finally { await page.close() }
}

async function guestPage(context, mobile, errors, targets) {
  const page = await context.newPage()
  await page.addInitScript(installMeasurements, targets)
  page.on('pageerror', error => errors.push(error.message))
  if (mobile) {
    const session = await context.newCDPSession(page)
    await session.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  }
  return page
}

async function benchmark(browser, wager, mobile) {
  const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }
  const context = await browser.newContext({
    viewport, isMobile: mobile, hasTouch: mobile, locale: 'en-US', serviceWorkers: 'block',
  })
  const errors = []
  const writes = []
  const readFailures = observePublicReads(context, {
    sample: mobile ? 'mobile' : 'desktop',
    track: (url, request) => url.origin === app && (
      url.pathname === statePath || url.pathname.startsWith(statePath + '/') ||
      request.isNavigationRequest()
    ),
  })
  try {
    await context.route('**/*', route => {
      const request = route.request()
      const url = new URL(request.url())
      if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return route.continue()
      if (url.hostname !== 'plausible.io') writes.push(request.method() + ' ' + url.origin + url.pathname)
      return route.abort()
    })
    const page = await guestPage(context, mobile, errors)
    const [stateResponse] = await Promise.all([
      page.waitForResponse(response => response.url() === stateUrl, { timeout }),
      page.goto(app, { waitUntil: 'domcontentloaded', timeout }),
    ])
    assert.equal(new URL(page.url()).origin, app)
    assert(stateResponse.ok(), 'Public Beacon API failed')
    const state = await stateResponse.json()
    assert.equal(state.descriptor?.bootstrapTxid, mutinynet.activations[mutinynet.defaultPool], 'Deployed vault changed')
    const vaults = poolVaults(state)
    await page.waitForFunction(() => performance.getEntriesByName('first-contentful-paint').length > 0, null, { timeout })
    let liveBlocked
    if (vaults.some(vault => vault.status === 'delayed') && vaults.every(vault => vault.status !== 'ready')) {
      const live = page.getByRole('button', { name: 'Live', exact: true })
      await page.locator('.live-pause').waitFor({ timeout })
      await live.click()
      assert.equal(await live.getAttribute('aria-pressed'), 'true')
      liveBlocked = await page.locator('.game-wager button[type=submit]').isDisabled()
      assert(liveBlocked, 'Delayed settlement exposed live wagering')
      await page.getByRole('button', { name: 'Practice', exact: true }).click()
    }
    const load = await page.evaluate(statePath => {
      const nav = performance.getEntriesByType('navigation')[0]
      const resources = performance.getEntriesByType('resource').filter(entry => new URL(entry.name).origin === location.origin)
      const appBundle = [...document.scripts].find(script => script.type === 'module' && script.src)?.src
      const scripts = resources.filter(r => new URL(r.name).pathname.endsWith('.js') && r.initiatorType !== 'worker')
      const telemetry = performance.getEntriesByType('resource').find(r => new URL(r.name).hostname === 'plausible.io' && r.initiatorType === 'script')
      const beacon = resources.find(r => new URL(r.name).pathname === statePath)
      return {
        initialScripts: scripts.map(r => ({
          path: new URL(r.name).pathname,
          startMs: Math.round(r.startTime),
          endMs: Math.round(r.responseEnd),
          decodedBytes: r.decodedBodySize,
          encodedBytes: r.encodedBodySize,
        })),
        initialScriptBytes: scripts.reduce((total, entry) => total + entry.decodedBodySize, 0),
        analyticsEndMs: telemetry ? Math.round(telemetry.responseEnd) : null,
        beaconStartMs: beacon ? Math.round(beacon.startTime) : null,
        domInteractiveMs: Math.round(nav.domInteractive),
        domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
        bundle: appBundle && new URL(appBundle).pathname,
        ttfbMs: Math.round(nav.responseStart - nav.startTime),
        fcpMs: Math.round(performance.getEntriesByName('first-contentful-paint')[0].startTime),
        sameOriginTransferBytes: nav.transferSize + resources.reduce((total, entry) => total + entry.transferSize, 0),
        sameOriginEncodedBodyBytes: nav.encodedBodySize + resources.reduce((total, entry) => total + entry.encodedBodySize, 0),
      }
    }, statePath)
    const pageTiming = {
      ...load, beaconMs: await resourceMs(page, stateUrl), poolState: state.status,
      ...(vaults.length === 2 && { vaultStates: vaults.map(vault => ({
        controlAssetId: vault.descriptor.controlAssetId, status: vault.status,
        outpoint: vault.snapshot?.outpoint, equitySats: vault.snapshot?.navSats,
      })) }),
      settlementIssue: state.settlementIssue, settlementIssueAt: state.settlementIssueAt, guestLiveBlocked: liveBlocked,
    }
    const source = drawSource(wager)
    const relays = new Set(source.relays.map(base => `${base}/${source.chainHash}/public/${wager.round}`))
    let reads = 0, workers = 0, indexWorkers = 0, infoReads = 0, outputReads = 0
    const batches = []
    const countReads = request => {
      if (request.method() !== 'GET') return
      if (relays.has(request.url())) reads++
      const url = new URL(request.url())
      if (url.origin !== 'https://mutinynet.arkade.sh') return
      if (url.pathname === '/v1/info') infoReads++
      if (url.pathname === '/v1/indexer/vtxos') outputReads++
      if (url.pathname === '/v1/indexer/virtualTxs') {
        batches.push(url.searchParams.getAll('txids').length)
      }
    }
    context.on('request', countReads)
    page.on('worker', worker => {
      const path = new URL(worker.url()).pathname
      if (path.includes('wagerProof.worker')) workers++
      if (path.includes('poolCheck.worker')) indexWorkers++
    })
    const receipt = await readReceipt(page, wager, mobile)
    const receiptReads = reads, receiptWorkers = workers
    receipt.indexBatchSizes = batches.splice(0)
    receipt.indexReads = { indexWorkers, infoReads, outputReads }
    indexWorkers = infoReads = outputReads = 0
    const pool = await readPool(page, mobile, wager)
    context.off('request', countReads)
    pool.indexBatchSizes = batches
    pool.indexReads = { indexWorkers, infoReads, outputReads }
    const proofReads = receipt.browserProof === `${source.name} proof verified` &&
      pool.batch?.round === wager.round && pool.batch.browserProof === receipt.browserProof
      ? { round: wager.round, receiptReads, receiptWorkers, poolReads: reads - receiptReads, poolWorkers: workers - receiptWorkers }
      : undefined
    await page.close()
    const direct = process.argv.includes('--direct') ? {
      receipt: await directVisit(context, mobile, errors, wager, false),
      pool: await directVisit(context, mobile, errors, wager, true),
    } : undefined
    assert.deepEqual(writes, [], 'Benchmark attempted a write')
    assert.deepEqual(errors, [], 'Application reported browser errors')
    assert.equal(readFailures.length, 0, 'Public reads failed during this sample. See publicReadFailure diagnostics.')
    console.log(JSON.stringify({ viewport, cpuThrottle: mobile ? 4 : 1, navigation: pageTiming, receipt, pool, proofReads, direct }))
  } finally { await context.close() }
}

const wager = await inspectLiveWager(order, { lane: mutinynet.defaultPool })
if (wager) {
  console.log(JSON.stringify({ liveWager: wager }))
  const browser = await chromium.launch(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH }
    : { channel: 'chrome' })
  try {
    for (const mobile of [false, true]) await benchmark(browser, wager, mobile)
  } finally { await browser.close() }
} else {
  console.error('MutinyNet has no indexed live wager to benchmark.')
  process.exitCode = 2
}

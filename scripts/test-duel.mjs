import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { deriveQuicknetDraw, fetchRound, timeOfRound } from '@arkade-os/spellbook/quicknet'
import { chromium } from 'playwright-core'

const port = Number(process.env.COINFLIP_BEACON_PORT || 49113)
assert(Number.isInteger(port) && port > 0 && port < 65536, 'Set COINFLIP_BEACON_PORT to a local port')
const app = 'http://127.0.0.1:' + port
const artifacts = process.env.COINFLIP_DUEL_ARTIFACTS
const proofPath = /\/public\/\d+$/
const roomId = /^[a-f0-9]{32}$/
const verificationTimeout = 45_000
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const dialog = page => page.getByRole('dialog', { name: 'Coinflip Duel', exact: true })

async function localApi(path) {
  const response = await fetch(app + '/api/' + path, { redirect: 'error', signal: AbortSignal.timeout(5_000) })
  assert.equal(response.status, 200, 'Expected a running local preview at ' + app)
  return response.json()
}

async function clickWithFeedback(control, message) {
  await control.evaluate((element, expected) => {
    const status = element.closest('dialog').querySelector('.duel-status strong')
    window.duelFeedback = undefined
    element.addEventListener('click', () => {
      const start = performance.now()
      const observer = new MutationObserver(() => {
        if (status.textContent.trim() !== expected) return
        observer.disconnect()
        requestAnimationFrame(() => { window.duelFeedback = performance.now() - start })
      })
      observer.observe(status, { childList: true, subtree: true, characterData: true })
      setTimeout(() => observer.disconnect(), 5_000)
    }, { capture: true, once: true })
  }, message)
  await control.click()
  await control.page().waitForFunction(() => window.duelFeedback !== undefined, null, { timeout: 5_000 })
  return control.page().evaluate(() => Math.round(window.duelFeedback))
}

async function assertFits(page) {
  assert(await page.evaluate(() => {
    const modal = document.querySelector('dialog.coin-duel')
    const { left, right, bottom } = modal.getBoundingClientRect()
    return document.documentElement.scrollWidth <= innerWidth &&
      modal.scrollWidth <= modal.clientWidth + 1 &&
      left >= 0 && right <= innerWidth && bottom <= innerHeight
  }), 'Duel overflows the 360 px mobile viewport')
}

async function inviteUrl(modal) {
  const field = modal.getByRole('textbox', { name: 'Invite link', exact: true })
  await field.waitFor()
  const url = new URL(await field.inputValue())
  assert.equal(url.origin, app)
  assert.equal(url.pathname, '/')
  assert.match(url.searchParams.get('duel') || '', roomId)
  return url
}

async function assertResult(modal, round, face, label) {
  const result = modal.locator('.duel-result')
  await result.waitFor({ timeout: verificationTimeout })
  assert.equal((await result.textContent()).trim(), face + ' · ' + label)
  assert.equal((await modal.locator('.duel-round').textContent()).trim(),
    'Quicknet round ' + round.toLocaleString('en-US') + ' · Verified')
}

async function screen(page, name) {
  if (!artifacts) return
  await mkdir(artifacts, { recursive: true })
  await page.screenshot({ path: join(artifacts, 'duel-' + name + '.png') })
}

const network = await localApi('network')
assert.equal(network.network, 'regtest', 'Run the browser smoke against the local regtest preview')
const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH }
  : { channel: 'chrome' })
const errors = []
const writes = []
try {
  const hostContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' })
  const guestContext = await browser.newContext({
    viewport: { width: 360, height: 740 }, locale: 'en-US', reducedMotion: 'reduce', isMobile: true, hasTouch: true,
  })
  const [host, guest] = await Promise.all([hostContext.newPage(), guestContext.newPage()])
  for (const page of [host, guest]) {
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.origin === app && request.method() !== 'GET') writes.push([request.method(), url.pathname])
    })
    await page.route('**/plausible.io/**', route => route.abort())
  }
  const started = performance.now()
  await host.goto(app, { waitUntil: 'domcontentloaded' })
  await button(host, 'Coinflip').click()
  const challenge = button(host, 'Challenge a friend')
  await challenge.evaluate(control => {
    control.addEventListener('click', () => {
      const start = performance.now()
      const frame = () => {
        if (document.querySelector('dialog.coin-duel[open]')) window.duelOpenMs = performance.now() - start
        else requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
    }, { capture: true, once: true })
  })
  await challenge.click()
  const hostDuel = dialog(host)
  await hostDuel.waitFor()
  await host.waitForFunction(() => window.duelOpenMs !== undefined)
  const openMs = await host.evaluate(() => Math.round(window.duelOpenMs))
  await hostDuel.getByRole('radio', { name: 'Heads', exact: true }).check()
  const createMs = await clickWithFeedback(button(hostDuel, 'Create invite'), 'Creating invite…')
  const invite = await inviteUrl(hostDuel)
  const id = invite.searchParams.get('duel')
  const initial = await localApi('duels/' + id)
  assert.equal(initial.side, 0)
  assert.equal(initial.guest, null)
  assert.equal(initial.round, null)

  let blockedRelays = 0
  const publishing = new Set()
  let retries = 0
  await hostContext.route(proofPath, route => {
    const url = route.request().url()
    if (publishing.has(url)) {
      retries++
      return route.continue()
    }
    publishing.add(url)
    return route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await guestContext.route(proofPath, route => {
    blockedRelays++
    return route.abort('failed')
  })
  await guest.goto(invite.href, { waitUntil: 'domcontentloaded' })
  const guestDuel = dialog(guest)
  const joinDuel = button(guestDuel, 'Join as Tails')
  await joinDuel.waitFor()
  await assertFits(guest)
  await screen(guest, 'invite-mobile')
  assert.deepEqual(await localApi('duels/' + id), initial, 'Opening a link must not claim the guest seat')
  assert.equal(await guestDuel.locator('.duel-result').count(), 0)
  const deniedProof = guestContext.waitForEvent('requestfailed', {
    predicate: request => proofPath.test(new URL(request.url()).pathname), timeout: verificationTimeout,
  })
  const joining = Date.now()
  const joinMs = await clickWithFeedback(joinDuel, 'Joining duel…')
  await guestDuel.locator('.duel-round').waitFor()
  const matched = await localApi('duels/' + id)
  assert.match(matched.guest || '', roomId)
  assert.notEqual(matched.host, matched.guest)
  assert.equal(matched.host, initial.host)
  assert.equal(matched.side, initial.side)
  assert(Number.isSafeInteger(matched.round) && timeOfRound(matched.round) * 1000 > joining)
  const [proof] = await Promise.all([
    (async () => {
      await hostDuel.locator('.duel-result').waitFor({ timeout: verificationTimeout })
      return fetchRound(matched.round, { timeoutMs: 8_000 })
    })(),
    deniedProof,
  ])
  assert(blockedRelays > 0, 'Expected the guest to request a proof during the relay outage')
  assert(retries > 0, 'Host should retry an unpublished round')
  assert([...publishing].every(url => url.endsWith('/public/' + matched.round)))
  await hostContext.unroute(proofPath)
  assert.equal(await guestDuel.locator('.duel-result').count(), 0, 'Results require a verified signature')
  await guestContext.unroute(proofPath)

  const round = matched.round
  const winner = deriveQuicknetDraw(proof.signature, new TextEncoder().encode('coinflip/duel/v1'),
    Buffer.from(id + matched.host + matched.guest, 'hex'), matched.side)[0] % 2
  const face = winner === 0 ? 'Heads' : 'Tails'
  const hostLabel = winner === 0 ? 'You won' : 'Guest won'
  const guestLabel = winner === 0 ? 'Host won' : 'You won'
  const retryGuest = button(guestDuel, 'Retry')
  const recovered = await Promise.race([
    retryGuest.waitFor({ timeout: verificationTimeout }).then(() => false),
    guestDuel.locator('.duel-result').waitFor({ timeout: verificationTimeout }).then(() => true),
  ])
  if (!recovered) await retryGuest.click()
  await Promise.all([assertResult(hostDuel, round, face, hostLabel), assertResult(guestDuel, round, face, guestLabel)])
  await assertFits(guest)
  await screen(host, 'verified-desktop')
  await screen(guest, 'verified-mobile')
  await Promise.all([host.reload({ waitUntil: 'domcontentloaded' }), guest.reload({ waitUntil: 'domcontentloaded' })])
  await Promise.all([assertResult(dialog(host), round, face, hostLabel), assertResult(dialog(guest), round, face, guestLabel)])

  await button(dialog(host), 'Rematch').click()
  const rematch = await inviteUrl(dialog(host))
  const rematchId = rematch.searchParams.get('duel')
  assert.notEqual(rematchId, id)
  const next = await localApi('duels/' + rematchId)
  assert.equal(next.side, initial.side)
  assert.equal(next.guest, null)
  assert.equal(next.round, null)
  assert.deepEqual(await localApi('duels/' + id), matched, 'A rematch must leave the previous result intact')
  for (const page of [host, guest]) {
    await button(dialog(page), 'Leave duel').click()
    await dialog(page).waitFor({ state: 'hidden' })
    await page.waitForURL(url => !url.searchParams.has('duel'))
  }
  assert.deepEqual(errors, [], 'Browser errors during a duel')
  assert.deepEqual(writes, [['POST', '/api/duels'], ['POST', '/api/duels/' + id + '/join'], ['POST', '/api/duels']])
  console.log(`Practice duel verified on desktop and mobile 360 px in ${Math.round(performance.now() - started)} ms`)
  console.log(`Opened dialog in ${openMs} ms, invite feedback in ${createMs} ms, join feedback in ${joinMs} ms`)
  console.log(`Quicknet round ${round} produced ${face} for both players after the guest's relay outage`)
} finally {
  await browser.close()
}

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
  const evmnetApi = origin + '/api/admin/quicknet?drand=evmnet'
  const faucetUrl = 'https://faucet.mutinynet.com/'
  const faucetCalls = []
  const writes = []
  const evmnetCalls = []
  const errors = []
  const wallet = { network: 'regtest', address: 'operator-test-address', balance: { available: 0, boarding: { total: 0 } } }
  let state = { status: 'unprovisioned', canCreate: false }
  const terms = {
    depositFeeBps: 50, withdrawalFeeBps: 75, games: 2, admissionProof: 1, atomicLiquidity: 1, drand: 'evmnet',
    directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1, partialFill: 1,
  }
  const controlAssetId = 'c0'.repeat(34)
  const refundedOutpoint = 'bb'.repeat(32) + ':0'
  const checkedOutpoint = 'cc'.repeat(32) + ':0'
  const retryIssue = 'The operator did not confirm the proof. Retry this check or refund the same 1,000 sats.'
  let evmnet = { status: 'ready', drand: 'evmnet', address: 'beacon-address', round: 22936000, amount: 1000, revision: '1'.repeat(64) }
  function reportEvmnet(status, revision, fields = {}) {
    evmnet = { status, drand: evmnet.drand, address: evmnet.address, round: evmnet.round, amount: evmnet.amount, revision: revision.repeat(64), ...fields }
  }
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.lastCopied = value } } })
  })
  // Context routing also intercepts the first request from the faucet tab.
  await page.context().route('**/*', route => {
    const request = route.request()
    if (request.url() === origin + '/') return route.fulfill({ contentType: 'text/html', body: dashboard })
    if (request.method() === 'GET' && request.url() === origin + '/api/wallet') {
      return state.status === 'unprovisioned' ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: wallet })
    }
    if (request.method() === 'GET' && request.url() === origin + '/api/admin/beacon') return route.fulfill({ json: state })
    if (request.url() === evmnetApi) {
      if (request.method() === 'GET') return route.fulfill({ json: evmnet })
      if (request.method() === 'POST') {
        const body = request.postDataJSON()
        evmnetCalls.push(body)
        if (body.revision !== evmnet.revision) return route.fulfill({ status: 409, json: { error: 'Check state changed' } })
        if (body.action === 'run' && evmnet.status === 'ready') {
          reportEvmnet('funded', '2', { outpoint: refundedOutpoint, issue: retryIssue })
        } else if (body.action === 'retry' && evmnet.status === 'funded') {
          reportEvmnet('funded', '3', { outpoint: refundedOutpoint, issue: retryIssue })
        } else if (body.action === 'refund' && evmnet.status === 'funded') {
          reportEvmnet('refunded', '4', { outpoint: refundedOutpoint })
        } else if (body.action === 'run' && evmnet.status === 'refunded') {
          reportEvmnet('pending', '5', { outpoint: checkedOutpoint, txid: 'dd'.repeat(32) })
        } else {
          errors.push('Unexpected Evmnet action ' + body.action + ' in ' + evmnet.status)
          return route.fulfill({ status: 409, json: { error: 'Unexpected Evmnet action' } })
        }
        return route.fulfill({ json: evmnet })
      }
    }
    if (request.method() === 'POST' && request.url().startsWith(origin + '/api/')) {
      const path = new URL(request.url()).pathname
      const body = request.postDataJSON()
      writes.push([path, body])
      if (path === '/api/admin/provision') {
        state = { status: 'unconfigured' }
        return route.fulfill({ json: { provisioned: true } })
      }
      if (path === '/api/wallet/settle') return route.fulfill({ json: { txid: 'operator-settlement' } })
      if (path === '/api/admin/beacon/bootstrap') {
        state = {
          status: 'ready', descriptor: { ...body, minHouseEdgeBps: 100, maxStakeBps: 2000, bootstrapTxid: 'ab'.repeat(32) },
          snapshot: { phase: 'idle', navSats: '40000', activeCount: 4, supply: '200000000000' },
          games: Array.from({ length: 4 }, () => ({ status: 'ready', snapshot: { phase: 'idle', navSats: '40000' } })),
          scale: { auto: true, desired: [true, true, true, true] },
        }
        return route.fulfill({ json: state })
      }
      if (path === '/api/admin/beacon/scale') {
        state.scale.auto = body.mode === 'auto'
        if (!state.scale.auto) state.scale.desired[body.lane] = body.mode === 'open'
        return route.fulfill({ json: state.scale })
      }
      if (path === '/api/admin/beacon/resume') {
        state.games[2].status = 'ready'
        delete state.games[2].admissionPause
        return route.fulfill({ json: { resumed: true } })
      }
    }
    if (request.method() === 'GET' && request.url() === faucetUrl) {
      faucetCalls.push({ body: request.postData(), referer: request.headers().referer })
      return route.fulfill({ contentType: 'text/html', body: '<title>Simulated faucet</title>' })
    }
    errors.push(request.url())
    return route.abort()
  })
  const faucet = page.locator('#faucet')
  const faucetAmount = page.locator('#faucet-amount')
  const review = page.locator('#review')
  const reviewDialog = page.locator('#confirm')
  const check = page.locator('#evmnet-check')
  const checkPanel = page.locator('#evmnet-check-field')
  const checkStatus = page.locator('#evmnet-status')
  const advanced = page.locator('#evmnet-advanced summary')
  const runCheck = page.locator('#evmnet-run')
  const retryCheck = page.locator('#evmnet-retry')
  const refundCheck = page.locator('#evmnet-refund')
  const refreshCheck = page.locator('#evmnet-refresh')
  const checkDialog = page.locator('#evmnet-confirm')
  const refundDialog = page.locator('#evmnet-refund-confirm')
  const actionResult = async (control, action) => {
    const response = page.waitForResponse(item =>
      item.url() === evmnetApi && item.request().method() === 'POST' && item.request().postDataJSON().action === action)
    await control.click()
    return response
  }
  const refreshEvmnet = async () => {
    const response = page.waitForResponse(item => item.url() === evmnetApi && item.request().method() === 'GET')
    await refreshCheck.click()
    assert((await response).ok())
  }
  const refresh = async () => {
    await page.goto(origin)
    await page.locator('#setup').waitFor()
    await page.locator('#equity').fill('200000')
  }
  await page.goto(origin)
  const createWallet = page.getByRole('button', { name: 'Create Elastic wallet' })
  await createWallet.waitFor()
  assert.equal(await createWallet.isEnabled(), false)
  state.canCreate = true
  await page.locator('#refresh').click()
  assert.equal(await page.locator('#overview').isVisible(), false)
  assert.equal(await faucet.isVisible(), false)
  assert.deepEqual(writes, [])
  await createWallet.click()
  await page.getByText('101,980 sats required', { exact: false }).waitFor()
  assert.equal(await faucet.isVisible(), false)
  assert.equal(await review.isEnabled(), false)
  assert.equal(await checkPanel.isVisible(), false)
  assert.equal(await page.getByRole('checkbox').count(), 0)
  assert.equal(await page.getByRole('navigation').count(), 0)
  wallet.balance.available = 201980
  wallet.balance.boarding = { total: 500, confirmed: 500 }
  await refresh()
  await page.locator('#settle').click()
  await page.getByText('Deposit settled. Transaction operator-settlement').waitFor()
  await review.click()
  assert.match(await page.locator('#review-summary').innerText(), /Four game vaults.*1,980 sats.*funded and admitted in one transaction/)
  assert.equal(await page.locator('#review-evmnet').isVisible(), false)
  await reviewDialog.getByRole('button', { name: 'Fund pool' }).click()
  await page.getByText('200,000 sats combined equity', { exact: false }).waitFor()
  assert.deepEqual(writes, [
    ['/api/admin/provision', { confirm: 'elastic' }],
    ['/api/wallet/settle', {}],
    ['/api/admin/beacon/bootstrap', { name: 'Elastic', initialNavSats: '200000', beacon: terms }],
  ])
  writes.length = 0
  wallet.network = 'mutinynet'
  wallet.balance = { available: 0, boarding: { total: 201980 } }
  state = { status: 'unconfigured' }
  await refresh()
  await runCheck.waitFor()
  assert.equal(await runCheck.isEnabled(), false)
  assert.equal(await faucet.isVisible(), false)
  wallet.balance.boarding.total = 0
  wallet.balance.available = 10000
  await refresh()
  await faucet.waitFor()
  assert.equal(await faucetAmount.innerText(), '191,980 sats')
  assert.equal(await page.locator('#faucet-address').innerText(), wallet.address)
  await page.getByRole('button', { name: 'Copy Arkade address' }).click()
  assert.equal(await page.evaluate(() => window.lastCopied), wallet.address)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.locator('#equity').fill('100000')
  assert.equal(await faucetAmount.innerText(), '91,980 sats')
  assert.match(await page.locator('#capacity').innerText(), /12,500/)
  await page.locator('#equity').fill('12499')
  assert.equal(await review.isEnabled(), false)
  await page.locator('#equity').fill('200000')
  assert.deepEqual(faucetCalls, [])
  const [popup] = await Promise.all([page.waitForEvent('popup'), faucet.click()])
  await popup.waitForLoadState()
  assert.equal(popup.url(), faucetUrl)
  assert.equal(await popup.evaluate(() => window.opener === null), true)
  await popup.close()
  assert.deepEqual(faucetCalls, [{ body: null, referer: undefined }])
  assert.deepEqual(writes, [])
  wallet.balance.available = 110000
  await page.locator('#refresh').click()
  await faucetAmount.filter({ hasText: /^91,980 sats$/ }).waitFor()
  wallet.balance.available = 201980
  await page.locator('#refresh').click()
  await page.locator('#available').filter({ hasText: /^201,980 sats$/ }).waitFor()
  await page.locator('#evmnet-run:enabled').waitFor()
  assert.equal(await faucet.isVisible(), false)
  assert.equal(await check.isVisible(), false)
  assert.deepEqual(evmnetCalls, [])
  assert.equal(await review.isEnabled(), false)
  await runCheck.click()
  await checkDialog.waitFor()
  assert.match(await checkDialog.innerText(), /1,000 sats/)
  assert.deepEqual(evmnetCalls, [])
  await checkDialog.getByRole('button', { name: 'Go back' }).click()
  assert.deepEqual(evmnetCalls, [])
  await runCheck.click()
  const approvedRun = checkDialog.getByRole('button', { name: 'Send 1,000 sats for check' })
  assert((await actionResult(approvedRun, 'run')).ok())
  await retryCheck.waitFor()
  await refundCheck.waitFor()
  await checkStatus.getByText('Check funded.', { exact: false }).waitFor()
  await page.locator('#equity').fill('201000')
  assert.equal(await faucet.isVisible(), false, 'A funded check must be reconciled before requesting more')
  await page.locator('#equity').fill('200000')
  const rejectionMessage = checkPanel.getByText(retryIssue)
  await rejectionMessage.waitFor()
  assert.match(await checkPanel.locator('h3').innerText(), /drand evmnet \(BN254\)/)
  assert.equal(await review.isEnabled(), false)
  await refresh()
  await retryCheck.waitFor()
  assert.equal(evmnetCalls.length, 1)
  await refreshEvmnet()
  assert.equal(evmnetCalls.length, 1)
  await rejectionMessage.waitFor()
  reportEvmnet('funded', '2', {
    outpoint: refundedOutpoint, issue: 'raw provider error should stay hidden',
  })
  await refreshEvmnet()
  assert.equal(await checkPanel.getByText('raw provider error should stay hidden').count(), 0)
  assert((await actionResult(retryCheck, 'retry')).ok())
  await rejectionMessage.waitFor()
  await refundCheck.click()
  await refundDialog.waitFor()
  assert.equal(evmnetCalls.length, 2)
  assert((await actionResult(refundDialog.getByRole('button', { name: 'Return sats to wallet' }), 'refund')).ok())
  await runCheck.waitFor()
  assert.equal(await review.isEnabled(), false)
  await runCheck.click()
  assert((await actionResult(approvedRun, 'run')).ok())
  await checkStatus.getByText(/index(ed|er|ing)?/i).waitFor()
  assert.equal(await review.isEnabled(), false)
  const fundedAt = Date.now()
  reportEvmnet('verified', '6', {
    outpoint: checkedOutpoint, txid: 'dd'.repeat(32), fundedAt, expiresAt: fundedAt + 900_000,
  })
  await refreshEvmnet()
  await checkStatus.getByText('drand evmnet (BN254) verified.', { exact: false }).waitFor()
  assert.match(await page.locator('#evmnet-detail').innerText(), /1,000 sats returned.*local time/)
  await page.locator('#evmnet-receipt summary').click()
  assert.equal(await page.locator('#evmnet-funding').innerText(), checkedOutpoint)
  assert.equal(await page.locator('#evmnet-return').innerText(), 'dd'.repeat(32))
  await review.click()
  assert.equal(await page.locator('#review-evmnet').isVisible(), true)
  await page.clock.setFixedTime(new Date(fundedAt + 910_000))
  await reviewDialog.getByRole('button', { name: 'Fund pool' }).click()
  await page.getByText('The beacon check changed.', { exact: false }).waitFor()
  assert.deepEqual(writes, [])
  await page.clock.setFixedTime(new Date())
  assert.deepEqual(evmnetCalls, [
    { action: 'run', revision: '1'.repeat(64) }, { action: 'retry', revision: '2'.repeat(64) },
    { action: 'refund', revision: '3'.repeat(64) }, { action: 'run', revision: '4'.repeat(64) },
  ])
  reportEvmnet('verified', '7', { drand: undefined, outpoint: checkedOutpoint, fundedAt, expiresAt: fundedAt + 900_000 })
  await refresh()
  await checkPanel.getByText('The server returned an invalid beacon check status.').waitFor()
  assert.equal(await review.isEnabled(), false, 'A proof without a chain cannot unlock creation')
  reportEvmnet('verified', '7', { drand: 'evmnet', outpoint: checkedOutpoint, fundedAt, expiresAt: fundedAt - 1 })
  await refresh()
  await checkPanel.getByText('This proof is too old', { exact: false }).waitFor()
  assert.equal(await review.isEnabled(), false)
  reportEvmnet('ready', '7', { drand: 'evmnet' })
  await refresh()
  await advanced.click()
  await check.waitFor()
  await check.fill('invalid-outpoint')
  assert.equal(await review.isEnabled(), false)
  await check.fill('aa'.repeat(32) + ':0')
  await review.click()
  assert.equal(await page.locator('#review-evmnet').isVisible(), true)
  assert.match(await reviewDialog.innerText(), /200,000 sats in equity/)
  assert.match(await page.locator('#review-summary').innerText(), /Four game vaults/)
  await page.getByRole('button', { name: 'Go back' }).click()
  state.status = 'initializing'
  state.bootstrapPartialFill = true
  wallet.balance.available = 0
  await refresh()
  assert.equal(await faucet.isVisible(), false)
  assert.equal(await review.isEnabled(), true, 'An interrupted setup may already have spent its initial input')
  assert.equal(await page.locator('#evmnet-check').isVisible(), false)
  state.awaitingGenesisCheck = true
  await refresh()
  await checkPanel.waitFor()
  assert.equal(await review.isEnabled(), false)
  await advanced.click()
  await page.locator('#evmnet-check:enabled').waitFor()
  assert.equal(await check.evaluate(input => input.required), true)
  delete state.awaitingGenesisCheck
  state.reconcilingGenesis = true
  await refresh()
  assert.equal(await checkPanel.isVisible(), true)
  assert.equal(await page.locator('#reconcile-genesis').isVisible(), true)
  await review.click()
  assert.match(await page.locator('#review-summary').innerText(), /Four game vaults/)
  assert.equal(await page.locator('#review-evmnet').isVisible(), false)
  await page.getByRole('button', { name: 'Go back' }).click()
  await refresh()
  await advanced.click()
  await check.fill('bb'.repeat(32) + ':1')
  await review.click()
  assert.match(await page.locator('#review-summary').innerText(), /Four game vaults/)
  assert.equal(await page.locator('#review-evmnet').isVisible(), true)
  await page.getByRole('button', { name: 'Go back' }).click()
  delete state.reconcilingGenesis
  delete state.bootstrapPartialFill
  state.status = 'unconfigured'
  wallet.balance.available = 201980
  reportEvmnet('verified', '7', {
    outpoint: checkedOutpoint, txid: 'dd'.repeat(32), fundedAt, expiresAt: fundedAt + 900_000,
  })
  await refresh()
  await review.click()
  await reviewDialog.getByRole('button', { name: 'Fund pool' }).click()
  await page.getByText('200,000 sats combined equity', { exact: false }).waitFor()
  assert.equal(await page.locator('#activation-tx').textContent(), state.descriptor.bootstrapTxid)
  assert.equal(await page.locator('#games article').count(), 4)
  assert.equal(await page.locator('#fees').innerText(), '0.5% / 0.75%')
  assert.equal(await page.locator('#terms').innerText(), '1% / 20%')
  assert.equal(await page.locator('#address').innerText(), wallet.address)
  await page.getByRole('button', { name: 'Close vault D' }).click()
  await page.getByText('Manual', { exact: true }).waitFor()
  await page.getByText('Closing requested', { exact: false }).waitFor()
  await page.getByRole('button', { name: 'Open vault D' }).click()
  await page.getByRole('button', { name: 'Resume automatic scaling' }).click()
  await page.getByText('Automatic', { exact: true }).waitFor()
  const refreshStatus = async () => {
    const received = page.waitForResponse(origin + '/api/admin/beacon')
    await page.locator('#refresh').click()
    await received
    await page.getByRole('button', { name: 'Refresh status', exact: true }).waitFor()
  }
  const fourth = state.games[3]
  state.games[3] = { status: 'unavailable', snapshot: null }
  await refreshStatus()
  assert.equal(await page.locator('#scale-detail').innerText(), 'Waiting for matching vault snapshots.')
  assert.match(await page.locator('#games article').last().innerText(), /Unavailable/)
  assert.equal(await page.locator('#nav').innerText(), '40,000 sats')
  state.games[3] = fourth

  const game = state.games[2]
  game.descriptor = { controlAssetId }
  game.status = 'delayed'
  game.snapshot = {
    phase: 'funded', navSats: '40000', outpoint: { txid: 'a'.repeat(64), vout: 0 },
    batch: { round: 34757129 }, recoveryReason: 'The vault head is still indexed.',
  }
  game.settlementIssue = 'proof-unavailable'
  await refreshStatus()
  const card = page.locator('#games article').nth(2)
  const issue = card.locator('.issue')
  const proofRecovery = card.locator('.proof')
  const attempts = card.locator('.attempts')
  assert.equal(await issue.innerText(), 'No relay supplied a verified evmnet proof yet.')
  assert.equal(await page.locator('#vault-status').innerText(), 'Idle')
  assert.match(await card.innerText(), /Settlement delayed.*Round 34,757,129/)
  assert.equal(await proofRecovery.innerText(), '')
  assert.equal(await attempts.innerText(), '')
  assert.equal(await page.getByRole('button', { name: 'Close vault D' }).isEnabled(), true)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  delete game.settlementIssue
  for (const [status, message] of [
    ['saved', 'A rechecked local copy of this round’s evmnet proof is available. The operator still needs to execute settlement.'],
    ['missing', 'No local evmnet proof is saved for this round.'],
    ['invalid', 'The saved evmnet proof for this round failed verification.'],
    ['unavailable', 'The console could not check for a local evmnet proof for this round.'],
  ]) {
    game.proofRecovery = status
    await refreshStatus()
    assert.equal(await proofRecovery.innerText(), message)
  }
  game.proofRecovery = 'saved'
  const submittedAttempt = {
    ...game.snapshot.outpoint, round: game.snapshot.batch.round, count: 2,
    firstAt: 1797100000, lastAt: 1797100020, outcome: 'submitted',
  }
  game.settlementAttempts = { ...submittedAttempt, outcome: 'build-failed' }
  await refreshStatus()
  assert.match(await attempts.innerText(), /^2 attempts · Transaction build failed · First .+ · Last .+/)
  for (const mismatch of [{ txid: 'b'.repeat(64) }, { vout: 1 }, { round: 34757130 }]) {
    game.settlementAttempts = { ...submittedAttempt, ...mismatch }
    await refreshStatus()
    assert.equal(await attempts.innerText(), '')
  }
  game.settlementAttempts = submittedAttempt
  await refreshStatus()
  assert.match(await proofRecovery.innerText(), /still needs to execute settlement/)
  assert.match(await attempts.innerText(), /^2 attempts · Submitted, awaiting indexed settlement/)
  game.snapshot = { phase: 'idle', navSats: '40000' }
  await refreshStatus()
  assert.equal(await issue.innerText(), '')
  assert.equal(await proofRecovery.innerText(), '')
  assert.equal(await attempts.innerText(), '')

  game.status = 'paused'
  game.admissionPause = 'unsupported-proof'
  game.snapshot.readyForOperations = true
  game.rejectedBatch = { txid: 'b'.repeat(64), round: 34757129 }
  await refreshStatus()
  const resume = page.locator('#resume-admissions')
  assert.match(await issue.innerText(), /Checking the indexed settlement for round 34,757,129/)
  assert.equal(await resume.isVisible(), false)
  reportEvmnet('funded', '8', { outpoint: refundedOutpoint, issue: retryIssue })
  delete game.rejectedBatch
  await refreshStatus()
  assert.equal(await resume.isVisible(), true)
  assert.equal(await checkPanel.evaluate(node => node.closest('form')?.id), 'resume-admissions')
  assert.equal(await page.locator('#resume-button').isEnabled(), false)
  await retryCheck.waitFor()
  assert.equal(await refundCheck.isVisible(), true)
  const resumeProofAt = Date.now()
  const resumeOutpoint = 'ee'.repeat(32) + ':1'
  reportEvmnet('verified', '8', { outpoint: resumeOutpoint, fundedAt: resumeProofAt, expiresAt: resumeProofAt + 900_000 })
  await refreshEvmnet()
  const resumed = page.waitForResponse(item => item.url() === origin + '/api/admin/beacon/resume' && item.request().method() === 'POST')
  await page.getByRole('button', { name: 'Verify and resume vault C' }).click()
  assert((await resumed).ok())
  await page.getByText('Proof verified. This vault can accept wagers again.').waitFor()
  await resume.waitFor({ state: 'hidden' })
  assert.deepEqual(writes, [
    ['/api/admin/beacon/bootstrap', { name: 'Elastic', initialNavSats: '200000', quicknetCheck: checkedOutpoint, beacon: terms }],
    ['/api/admin/beacon/scale', { mode: 'close', lane: 3 }],
    ['/api/admin/beacon/scale', { mode: 'open', lane: 3 }],
    ['/api/admin/beacon/scale', { mode: 'auto' }],
    ['/api/admin/beacon/resume', { quicknetCheck: resumeOutpoint, controlAssetId }],
  ])
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.equal(faucetCalls.length, 1)
  assert.deepEqual(errors, [])
  console.log('Verified Elastic wallet setup, funding, evmnet proof retries and refunds, interrupted creation, four-vault scaling, isolated settlement and targeted resumption with intercepted requests.')
} finally {
  await browser.close()
}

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
  const faucetUrl = 'https://faucet.mutinynet.com/'
  const faucetCalls = []
  const northCalls = []
  const directCalls = []
  const pairedCalls = []
  const elasticCalls = []
  let elasticBalance = 100000
  let elasticState = { status: 'unprovisioned', canCreate: true }
  const retirementCalls = []
  let pairedActive = false
  const retirement = { status: 'ready', supply: '20000000000', equity: '20010', address: 'operator-direct-address', revision: 'ab'.repeat(32) }
  const setupCalls = []
  const resumeCalls = []
  const quicknetCalls = []
  const checkedChains = []
  const errors = []
  const wallet = { network: 'regtest', address: 'operator-test-address', balance: { available: 0, boarding: { total: 0 } } }
  const state = { status: 'unconfigured' }
  const refundedOutpoint = 'bb'.repeat(32) + ':0'
  const checkedOutpoint = 'cc'.repeat(32) + ':0'
  const proofRejection = {
    kind: 'unsupported-proof', candidateTxid: 'ee'.repeat(32), position: 229,
    observedAt: Date.now(), rayId: '0123456789abcdef',
  }
  const retryIssue = 'The operator did not confirm the proof. Retry this check or refund the same 1,000 sats.'
  let quicknet = { status: 'ready', drand: 'evmnet', address: 'beacon-address', round: 22936000, amount: 1000, revision: '1'.repeat(64) }
  function reportQuicknet(status, revision, fields = {}) {
    quicknet = { status, drand: quicknet.drand, address: quicknet.address, round: quicknet.round, amount: quicknet.amount, revision: revision.repeat(64), ...fields }
  }
  const northWallet = { network: 'regtest', address: 'operator-north-address', balance: { available: 200660, boarding: { confirmed: 500, total: 500 } } }
  const directWallet = { ...northWallet, network: 'mutinynet', address: 'operator-direct-address' }
  const directCheck = { ...quicknet, status: 'verified', outpoint: 'df'.repeat(32) + ':0', fundedAt: Date.now(), expiresAt: Date.now() + 900_000 }
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.lastCopied = value } } })
  })
  // Context routing also intercepts the first request from the faucet tab.
  await page.context().route('**/*', route => {
    const request = route.request()
    if ([origin + '/', origin + '/lanes/north/', origin + '/lanes/direct/', origin + '/lanes/paired/', origin + '/lanes/elastic/'].includes(request.url())) return route.fulfill({ contentType: 'text/html', body: dashboard })
    if (request.method() === 'GET' && request.url() === origin + '/api/lanes') return route.fulfill({ json: { lanes: ['primary', 'north', 'direct', 'paired', 'elastic'] } })
    if (request.url().startsWith(origin + '/lanes/elastic/api/')) {
      const path = new URL(request.url()).pathname.slice('/lanes/elastic'.length)
      if (request.method() === 'GET') {
        if (path === '/api/wallet') return elasticState.status === 'unprovisioned' ? route.fulfill({ status: 503, json: {} })
          : route.fulfill({ json: { ...directWallet, balance: { available: elasticBalance, boarding: { total: 0 } } } })
        if (path === '/api/admin/beacon') return route.fulfill({ json: elasticState })
        if (path === '/api/admin/quicknet') return route.fulfill({ json: directCheck })
      } else {
        const body = request.postDataJSON()
        elasticCalls.push([path, body])
        if (path === '/api/admin/provision') elasticState = { status: 'unconfigured' }
        if (path === '/api/admin/beacon/bootstrap') elasticState = {
          status: 'ready', descriptor: body, snapshot: { phase: 'idle', navSats: '20000', activeCount: 4, supply: '100000000000' },
          games: Array.from({ length: 4 }, () => ({ status: 'ready', snapshot: { phase: 'idle', navSats: '20000' } })),
          scale: { auto: true, desired: [true, true, true, true] },
        }
        if (path === '/api/admin/beacon/scale') {
          elasticState.scale.auto = body.mode === 'auto'
          if (!elasticState.scale.auto) elasticState.scale.desired[body.lane] = body.mode === 'open'
        }
        return route.fulfill({ json: elasticState })
      }
    }
    if (request.method() === 'GET' && request.url() === origin + '/lanes/paired/api/wallet') {
      return route.fulfill({ json: { ...directWallet, balance: { ...directWallet.balance, available: 200990 } } })
    }
    if (request.method() === 'GET' && request.url() === origin + '/lanes/paired/api/admin/beacon') {
      return route.fulfill({ json: pairedActive ? {
        status: 'ready', descriptor: { name: 'Direct', beacon: { pairedDirect: 1, drand: 'evmnet' } },
        snapshot: { phase: 'idle', navSats: '10000', supply: retirement.supply },
        peer: { status: 'ready', snapshot: { phase: 'idle', navSats: '10010', supply: retirement.supply } },
      } : { status: 'unconfigured' } })
    }
    if (request.url() === origin + '/lanes/paired/api/admin/beacon/retirement') {
      if (request.method() === 'POST') {
        retirementCalls.push(request.postDataJSON())
        Object.assign(retirement, { status: 'retired', recorded: retirementCalls.length > 1, txid: 'bc'.repeat(32) })
      }
      return route.fulfill({ json: retirement })
    }
    if (request.method() === 'GET' && request.url() === origin + '/lanes/paired/api/admin/quicknet?drand=evmnet') return route.fulfill({ json: directCheck })
    if (request.method() === 'POST' && request.url() === origin + '/lanes/paired/api/admin/beacon/bootstrap') {
      pairedCalls.push(request.postDataJSON())
      return route.fulfill({ json: { snapshot: {} } })
    }
    if (request.method() === 'GET' && request.url() === origin + '/api/wallet') return route.fulfill({ json: wallet })
    if (request.method() === 'GET' && request.url() === origin + '/api/admin/beacon') return route.fulfill({ json: state })
    if (request.url().startsWith(origin + '/api/admin/quicknet?drand=')) {
      const chain = new URL(request.url()).searchParams.get('drand')
      checkedChains.push(chain)
      if (request.method() === 'GET') return route.fulfill({ json: quicknet })
      if (request.method() === 'POST') {
        const body = request.postDataJSON()
        quicknetCalls.push(body)
        if (body.revision !== quicknet.revision) return route.fulfill({ status: 409, json: { error: 'Check state changed' } })
        if (body.action === 'run' && quicknet.status === 'ready') {
          reportQuicknet('funded', '2', { outpoint: refundedOutpoint, issue: retryIssue })
        } else if (body.action === 'retry' && quicknet.status === 'funded') {
          reportQuicknet('funded', '3', { outpoint: refundedOutpoint, issue: retryIssue })
        } else if (body.action === 'refund' && quicknet.status === 'funded') {
          reportQuicknet('refunded', '4', { outpoint: refundedOutpoint })
        } else if (body.action === 'run' && quicknet.status === 'refunded') {
          reportQuicknet('pending', '5', { outpoint: checkedOutpoint, txid: 'dd'.repeat(32) })
        } else {
          errors.push('Unexpected Quicknet action ' + body.action + ' in ' + quicknet.status)
          return route.fulfill({ status: 409, json: { error: 'Unexpected Quicknet action' } })
        }
        return route.fulfill({ json: quicknet })
      }
    }
    if (request.method() === 'POST' && request.url() === origin + '/api/admin/beacon/bootstrap') {
      setupCalls.push(request.postDataJSON())
      return route.fulfill({ json: { snapshot: {} } })
    }
    if (request.method() === 'POST' && request.url() === origin + '/api/admin/beacon/resume') {
      resumeCalls.push(request.postDataJSON())
      return route.fulfill({ json: { resumed: true } })
    }
    if (request.method() === 'GET' && request.url() === origin + '/lanes/north/api/admin/quicknet') {
      return route.fulfill({ json: { ...quicknet, status: 'ready', address: 'quicknet-north-address' } })
    }
    if (request.method() === 'GET' && request.url() === origin + '/lanes/north/api/wallet') return route.fulfill({ json: northWallet })
    if (request.method() === 'GET' && request.url() === origin + '/lanes/north/api/admin/beacon') return route.fulfill({ json: { status: 'unconfigured' } })
    if (request.method() === 'POST' && request.url() === origin + '/lanes/north/api/wallet/settle') {
      northCalls.push({ action: 'settle', body: request.postDataJSON() })
      return route.fulfill({ json: { txid: 'north-settlement' } })
    }
    if (request.method() === 'POST' && request.url() === origin + '/lanes/north/api/admin/beacon/bootstrap') {
      northCalls.push({ action: 'bootstrap', body: request.postDataJSON() })
      return route.fulfill({ json: { snapshot: {} } })
    }
    if (request.method() === 'GET' && request.url() === origin + '/lanes/direct/api/wallet') return route.fulfill({ json: directWallet })
    if (request.method() === 'GET' && request.url() === origin + '/lanes/direct/api/admin/beacon') return route.fulfill({ json: { status: 'unconfigured' } })
    if (request.method() === 'GET' && request.url() === origin + '/lanes/direct/api/admin/quicknet?drand=evmnet') {
      return route.fulfill({ json: directCheck })
    }
    if (request.method() === 'POST' && request.url() === origin + '/lanes/direct/api/admin/beacon/bootstrap') {
      directCalls.push(request.postDataJSON())
      return route.fulfill({ json: { snapshot: {} } })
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
  const check = page.locator('#quicknet-check')
  const checkPanel = page.locator('#quicknet-check-field')
  const checkStatus = page.locator('#quicknet-status')
  const advanced = page.locator('#quicknet-advanced summary')
  const runCheck = page.locator('#quicknet-run')
  const retryCheck = page.locator('#quicknet-retry')
  const refundCheck = page.locator('#quicknet-refund')
  const refreshCheck = page.locator('#quicknet-refresh')
  const checkDialog = page.locator('#quicknet-confirm')
  const refundDialog = page.locator('#quicknet-refund-confirm')
  const quicknetApi = origin + '/api/admin/quicknet?drand='
  const actionResult = async (control, action) => {
    const response = page.waitForResponse(item =>
      item.url().startsWith(quicknetApi) && item.request().method() === 'POST' && item.request().postDataJSON().action === action)
    await control.click()
    return response
  }
  const refreshQuicknet = async () => {
    const response = page.waitForResponse(item => item.url().startsWith(quicknetApi) && item.request().method() === 'GET')
    await refreshCheck.click()
    assert((await response).ok())
  }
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
  await runCheck.waitFor()
  assert.equal(await runCheck.isEnabled(), false)
  assert.equal(await faucet.isVisible(), false)
  wallet.balance.boarding.total = 0
  wallet.balance.available = 10000
  await refresh()
  await faucet.waitFor()
  assert.equal(await faucetAmount.innerText(), '190,660 sats')
  assert.equal(await page.locator('#faucet-address').innerText(), wallet.address)
  await page.getByRole('button', { name: 'Copy Arkade address' }).click()
  assert.equal(await page.evaluate(() => window.lastCopied), wallet.address)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.locator('#equity').fill('100000')
  assert.equal(await faucetAmount.innerText(), '90,660 sats')
  assert.match(await page.locator('#capacity').innerText(), /155,900/)
  await page.locator('#equity').fill('200000')
  assert.equal(await page.locator('#capacity').innerText(), '')
  assert.deepEqual(faucetCalls, [])
  const [popup] = await Promise.all([page.waitForEvent('popup'), faucet.click()])
  await popup.waitForLoadState()
  assert.equal(popup.url(), faucetUrl)
  assert.equal(await popup.evaluate(() => window.opener === null), true)
  await popup.close()
  assert.deepEqual(faucetCalls, [{ body: null, referer: undefined }])
  assert.deepEqual(setupCalls, [])
  wallet.balance.available = 110000
  await page.locator('#refresh').click()
  await faucetAmount.filter({ hasText: /^90,660 sats$/ }).waitFor()
  wallet.balance.available = 200660
  await page.locator('#refresh').click()
  await page.locator('#available').filter({ hasText: /^200,660 sats$/ }).waitFor()
  await page.locator('#quicknet-run:enabled').waitFor()
  assert.equal(await faucet.isVisible(), false)
  assert.equal(await check.isVisible(), false)
  assert.deepEqual(quicknetCalls, [])
  const atomic = page.getByLabel('Batch liquidity transfers with wagers')
  assert.equal(await atomic.isChecked(), true)
  assert.equal(await atomic.isDisabled(), true)
  assert.equal(await review.isEnabled(), false)
  await runCheck.click()
  await checkDialog.waitFor()
  assert.match(await checkDialog.innerText(), /1,000 sats/)
  assert.deepEqual(quicknetCalls, [])
  await checkDialog.getByRole('button', { name: 'Go back' }).click()
  assert.deepEqual(quicknetCalls, [])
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
  assert.equal(quicknetCalls.length, 1)
  await refreshQuicknet()
  assert.equal(quicknetCalls.length, 1)
  await rejectionMessage.waitFor()
  reportQuicknet('funded', '2', {
    outpoint: refundedOutpoint, issue: 'raw provider error should stay hidden',
    rejection: { ...proofRejection, candidateTxid: '<invalid>' },
  })
  await refreshQuicknet()
  assert.equal(await checkPanel.getByText('raw provider error should stay hidden').count(), 0)
  assert((await actionResult(retryCheck, 'retry')).ok())
  await rejectionMessage.waitFor()
  await refundCheck.click()
  await refundDialog.waitFor()
  assert.equal(quicknetCalls.length, 2)
  assert((await actionResult(refundDialog.getByRole('button', { name: 'Return sats to wallet' }), 'refund')).ok())
  await runCheck.waitFor()
  assert.equal(await review.isEnabled(), false)
  await runCheck.click()
  assert((await actionResult(approvedRun, 'run')).ok())
  await checkStatus.getByText(/index(ed|er|ing)?/i).waitFor()
  assert.equal(await review.isEnabled(), false)
  const fundedAt = Date.now()
  reportQuicknet('verified', '6', {
    outpoint: checkedOutpoint, txid: 'dd'.repeat(32), fundedAt, expiresAt: fundedAt + 900_000,
  })
  await refreshQuicknet()
  await checkStatus.getByText('drand evmnet (BN254) verified.', { exact: false }).waitFor()
  assert.match(await page.locator('#quicknet-detail').innerText(), /1,000 sats returned.*local time/)
  await page.locator('#quicknet-receipt summary').click()
  assert.equal(await page.locator('#quicknet-funding').innerText(), checkedOutpoint)
  assert.equal(await page.locator('#quicknet-return').innerText(), 'dd'.repeat(32))
  await review.click()
  assert.equal(await page.locator('#review-quicknet').isVisible(), true)
  await reviewDialog.getByRole('button', { name: 'Fund vault' }).click()
  await page.getByText('Vault setup confirmed.').waitFor()
  assert.deepEqual(setupCalls, [{
    name: 'Beacon Arcade', initialNavSats: '200000', quicknetCheck: checkedOutpoint,
    beacon: { depositFeeBps: 50, withdrawalFeeBps: 75, games: 2, admissionProof: 1, atomicLiquidity: 1, drand: 'evmnet' },
  }])
  assert.deepEqual(quicknetCalls, [
    { action: 'run', revision: '1'.repeat(64) }, { action: 'retry', revision: '2'.repeat(64) },
    { action: 'refund', revision: '3'.repeat(64) }, { action: 'run', revision: '4'.repeat(64) },
  ])
  assert(checkedChains.every(chain => chain === 'evmnet'))
  reportQuicknet('verified', '7', { drand: undefined, outpoint: checkedOutpoint, fundedAt, expiresAt: fundedAt + 900_000 })
  await refresh()
  assert.equal(await review.isEnabled(), false, 'A verified historical Quicknet proof does not unlock EVMNET creation')
  reportQuicknet('ready', '7', { drand: 'evmnet' })
  await refresh()
  await advanced.click()
  await check.waitFor()
  await check.fill('invalid-outpoint')
  assert.equal(await review.isEnabled(), false)
  await check.fill('aa'.repeat(32) + ':0')
  await review.click()
  assert.equal(await page.locator('#review-quicknet').isVisible(), true)
  assert.match(await reviewDialog.innerText(), /200,000 sats in equity/)
  assert.match(await page.locator('#review-summary').innerText(), /join wager batches/)
  await page.getByRole('button', { name: 'Go back' }).click()
  state.status = 'initializing'
  wallet.balance.available = 0
  await refresh()
  assert.equal(await faucet.isVisible(), false)
  assert.equal(await review.isEnabled(), true, 'An interrupted setup may already have spent its initial input')
  assert.equal(await page.locator('#quicknet-check').isVisible(), false)
  state.awaitingGenesisCheck = true
  await refresh()
  await checkPanel.waitFor()
  assert.equal(await review.isEnabled(), false)
  await advanced.click()
  await page.locator('#quicknet-check:enabled').waitFor()
  assert.equal(await check.evaluate(input => input.required), true)
  delete state.awaitingGenesisCheck
  state.reconcilingGenesis = true
  state.batchedLiquidity = false
  await refresh()
  assert.equal(await atomic.isChecked(), false)
  assert.equal(await atomic.isDisabled(), true)
  assert.equal(await checkPanel.isVisible(), true)
  assert.equal(await page.locator('#reconcile-genesis').isVisible(), true)
  await review.click()
  assert.match(await page.locator('#review-summary').innerText(), /require an idle vault/)
  assert.equal(await page.locator('#review-quicknet').isVisible(), false)
  await page.getByRole('button', { name: 'Go back' }).click()
  state.batchedLiquidity = true
  await refresh()
  assert.equal(await atomic.isChecked(), true)
  await advanced.click()
  await check.fill('bb'.repeat(32) + ':1')
  await review.click()
  assert.match(await page.locator('#review-summary').innerText(), /join wager batches/)
  assert.equal(await page.locator('#review-quicknet').isVisible(), true)
  await page.getByRole('button', { name: 'Go back' }).click()
  delete state.reconcilingGenesis
  delete state.batchedLiquidity
  const refreshStatus = async () => {
    const received = page.waitForResponse(origin + '/api/admin/beacon')
    await page.locator('#refresh').click()
    await received
    await page.getByRole('button', { name: 'Refresh status', exact: true }).waitFor()
  }
  state.status = 'delayed'
  state.snapshot = {
    phase: 'funded', navSats: '200000', supply: '200000000000',
    outpoint: { txid: 'a'.repeat(64), vout: 0 },
    batch: { round: 34757129 }, recoveryReason: 'The vault head is still indexed.',
  }
  state.settlementIssue = 'unsupported-proof'
  await refreshStatus()
  const issue = page.locator('#settlement-issue')
  const proofRecovery = page.locator('#proof-recovery')
  const attempts = page.locator('#settlement-attempts')
  assert.equal(await issue.innerText(), 'Round 34,757,129 is pending. The operator rejected the Quicknet signature scheme.')
  assert.equal(await page.locator('#vault-status').innerText(), 'Settlement delayed')
  assert.equal(await page.locator('#vault-detail').innerText(), state.snapshot.recoveryReason)
  assert.equal(await proofRecovery.innerText(), '')
  assert.equal(await attempts.innerText(), '')
  const trace = page.locator('#verification-trace')
  const rejection = {
    candidateTxid: 'c'.repeat(64), operatorEvidence: 'matched', emulationContext: 'matched',
    failedCheck: { input: 0, script: 1, position: 425, opcode: 'OP_CHECKSIGFROMSTACK' },
    attemptWindow: { startMs: 1797127729247, endMs: 1797127733084 },
  }
  assert.equal(await trace.isVisible(), false)
  state.rejectedSettlement = rejection
  await refreshStatus()
  await trace.locator('summary').click()
  assert.match(await trace.innerText(), /OP_CHECKSIGFROMSTACK, byte 425/)
  assert.match(await trace.innerText(), /2026-12-13T02:08:49.247Z/)
  assert.match(await trace.innerText(), /“emulator rejected the request” within this time window/)
  assert.equal(await trace.locator('code').innerText(), 'ark_txid=' + rejection.candidateTxid)
  const digests = trace.locator('#submitted-psbts')
  assert.equal(await digests.isVisible(), false)
  const requestId = trace.locator('#verification-request')
  const ray = trace.locator('#verification-ray')
  assert.equal(await requestId.isVisible(), false)
  const submission = { arkPsbtSha256: 'a'.repeat(64), checkpointPsbtSha256: 'b'.repeat(64), operatorEcho: 'identical', rayId: '0123456789abcdef' }
  state.rejectedSettlement = { ...rejection, submission }
  await refreshStatus()
  assert.match(await digests.innerText(), /identical Ark PSBT/)
  assert.match(await digests.innerText(), /Hash the decoded Ark PSBT from the arkd error/)
  assert.equal(await requestId.isVisible(), true)
  assert.equal(await ray.innerText(), submission.rayId)
  assert.equal(await trace.locator('#ark-digest').innerText(), submission.arkPsbtSha256)
  assert.equal(await trace.locator('#checkpoint-digest').innerText(), submission.checkpointPsbtSha256)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  state.rejectedSettlement.submission = { ...submission, operatorEcho: 'different' }
  await refreshStatus()
  assert.match(await digests.innerText(), /different Ark PSBT/)
  assert.equal(await requestId.isVisible(), false)
  assert.equal(await ray.textContent(), '')
  for (const rayId of [undefined, '0123456789ABCDEF', submission.rayId + '\n', submission.rayId + '-IAD', ['0123456789abcdef']]) {
    state.rejectedSettlement.submission = { ...submission, rayId }
    await refreshStatus()
    assert.equal(await digests.isVisible(), true)
    assert.equal(await requestId.isVisible(), false)
    assert.equal(await ray.textContent(), '')
  }
  for (const change of [{ operatorEcho: 'na' }, { arkPsbtSha256: 'untrusted' }, { checkpointPsbtSha256: null }]) {
    state.rejectedSettlement.submission = { ...submission, ...change }
    await refreshStatus()
    assert.equal(await digests.isVisible(), false)
    assert.equal(await requestId.isVisible(), false)
    assert.equal(await ray.textContent(), '')
    assert.equal(await trace.locator('#ark-digest').textContent(), '')
    assert.equal(await trace.locator('#checkpoint-digest').textContent(), '')
  }
  for (const change of [{ operatorEvidence: 'mismatch' }, { emulationContext: 'unavailable' },
    { failedCheck: { ...rejection.failedCheck, input: 1 } }, { attemptWindow: { startMs: 10, endMs: 3 } }]) {
    state.rejectedSettlement = { ...rejection, submission, ...change }
    await refreshStatus()
    assert.equal(await trace.isVisible(), false)
    assert.equal(await trace.locator('code').textContent(), '')
  }
  state.rejectedSettlement = rejection
  state.settlementIssue = 'proof-unavailable'
  await refreshStatus()
  assert.equal(await trace.isVisible(), false)
  assert.equal(await issue.innerText(), 'Round 34,757,129 is pending. No relay supplied a verified Quicknet proof yet.')
  const historySummary = trace.locator('#rejection-history')
  const savedRejection = {
    ...rejection, candidateTxid: 'd'.repeat(64), submission: { ...submission, rayId: 'abcdef0123456789' },
    rawPsbt: 'private settlement PSBT',
  }
  const history = {
    ...state.snapshot.outpoint, round: state.snapshot.batch.round, count: 3,
    firstStartMs: 1797127720000, payloadChanges: 1, echoDifferences: 2, latest: savedRejection,
    checkpoint: 'private checkpoint PSBT',
  }
  delete state.rejectedSettlement
  state.rejectionHistory = history
  await refreshStatus()
  await trace.waitFor()
  if (!await trace.evaluate(details => details.open)) await trace.locator('summary').click()
  assert.match(await historySummary.innerText(), /Captured matched rejections · 3 since 2026-12-13T02:08:40.000Z/)
  assert.match(await historySummary.innerText(), /Outgoing payload changes · 1\. Different operator echoes · 2/)
  assert.match(await trace.locator('#verification-step').innerText(), /^Last captured rejection\./)
  assert.equal(await trace.locator('code').innerText(), 'ark_txid=' + savedRejection.candidateTxid)
  assert.match(await digests.innerText(), /identical Ark PSBT/)
  assert.equal(await requestId.isVisible(), true)
  assert.equal(await ray.innerText(), savedRejection.submission.rayId)
  assert.match(await issue.innerText(), /No relay supplied a verified Quicknet proof/)
  assert.doesNotMatch(await page.locator('main').textContent(), /private (settlement|checkpoint) PSBT/)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  delete state.settlementIssue
  await refreshStatus()
  assert.equal(await issue.innerText(), '')
  assert.match(await trace.locator('#verification-step').innerText(), /^Last captured rejection\./)
  for (const change of [
    { txid: 'b'.repeat(64) }, { vout: 1 }, { round: history.round + 1 },
    { count: 0 }, { payloadChanges: history.count }, { echoDifferences: history.count + 1 },
    { firstStartMs: savedRejection.attemptWindow.endMs },
    { latest: { ...savedRejection, candidateTxid: savedRejection.candidateTxid + '\n' } },
    { latest: { ...savedRejection, submission: { ...submission, checkpointPsbtSha256: 'private checkpoint PSBT' } } },
  ]) {
    state.rejectionHistory = { ...history, ...change }
    await refreshStatus()
    assert.equal(await trace.isVisible(), false)
    assert.equal(await historySummary.textContent(), '')
    assert.equal(await trace.locator('code').textContent(), '')
    assert.equal(await trace.locator('#checkpoint-digest').textContent(), '')
    assert.equal(await requestId.isVisible(), false)
    assert.equal(await ray.textContent(), '')
  }

  state.settlementIssue = 'unsupported-proof'
  state.rejectedSettlement = { ...rejection, submission }
  await refreshStatus()
  assert.equal(await historySummary.textContent(), '', 'Invalid stored history leaves the live trace available')
  assert.equal(await trace.locator('code').innerText(), 'ark_txid=' + rejection.candidateTxid)
  state.rejectionHistory = history
  await refreshStatus()
  assert.match(await historySummary.innerText(), /Captured matched rejections/)
  assert.doesNotMatch(await trace.locator('#verification-step').innerText(), /Last captured rejection/)
  assert.equal(await trace.locator('code').innerText(), 'ark_txid=' + rejection.candidateTxid)
  assert.match(await digests.innerText(), /identical Ark PSBT/)
  assert.equal(await ray.innerText(), submission.rayId, 'The live trace uses only its own request ID')
  state.rejectedSettlement = { ...rejection, submission: { ...submission, rayId: undefined } }
  await refreshStatus()
  assert.equal(await requestId.isVisible(), false, 'A live attempt cannot inherit the saved request ID')
  assert.equal(await ray.textContent(), '')
  delete state.rejectedSettlement
  delete state.settlementIssue

  for (const [status, message] of [
    ['saved', 'A rechecked local copy of this round’s Quicknet proof is available. The operator still needs to execute settlement.'],
    ['missing', 'No local Quicknet proof is saved for this round.'],
    ['invalid', 'The saved Quicknet proof for this round failed verification.'],
    ['unavailable', 'The console could not check for a local Quicknet proof for this round.'],
  ]) {
    state.proofRecovery = status
    await refreshStatus()
    assert.equal(await proofRecovery.innerText(), message)
  }
  state.proofRecovery = 'saved'
  const submittedAttempt = {
    ...state.snapshot.outpoint, round: state.snapshot.batch.round, count: 2,
    firstAt: 1797100000, lastAt: 1797100020, outcome: 'submitted',
  }
  state.settlementAttempts = { ...submittedAttempt, outcome: 'build-failed' }
  await refreshStatus()
  assert.match(await attempts.innerText(), /^2 attempts · Transaction build failed · First .+ · Last .+/)
  for (const mismatch of [{ txid: 'b'.repeat(64) }, { vout: 1 }, { round: 34757130 }]) {
    state.settlementAttempts = { ...submittedAttempt, ...mismatch }
    await refreshStatus()
    assert.equal(await attempts.innerText(), '')
  }
  state.settlementAttempts = submittedAttempt
  await refreshStatus()
  assert.match(await proofRecovery.innerText(), /still needs to execute settlement/)
  assert.match(await attempts.innerText(), /^2 attempts · Submitted, awaiting indexed settlement/)
  state.snapshot.phase = 'idle'
  await refreshStatus()
  assert.equal(await issue.innerText(), '')
  assert.equal(await trace.isVisible(), false)
  assert.equal(await historySummary.textContent(), '')
  assert.equal(await trace.locator('code').textContent(), '')
  assert.equal(await proofRecovery.innerText(), '')
  assert.equal(await attempts.innerText(), '')

  state.status = 'paused'
  state.admissionPause = 'unsupported-proof'
  state.snapshot.readyForOperations = true
  state.rejectedBatch = { txid: 'b'.repeat(64), round: state.snapshot.batch.round }
  await refreshStatus()
  const resume = page.locator('#resume-admissions')
  assert.match(await page.locator('#admission-issue').innerText(), /Checking the indexed settlement for round 34,757,129/)
  assert.equal(await resume.isVisible(), false)
  state.admissionPause = 'recovery-only'
  await refreshStatus()
  assert.match(await page.locator('#admission-issue').innerText(), /remains recovery only/)
  assert.equal(await resume.isVisible(), false)
  delete state.rejectedBatch
  state.admissionPause = 'unsupported-proof'
  await refreshStatus()
  assert.equal(await resume.isVisible(), true)
  assert.equal(await checkPanel.evaluate(node => node.closest('form')?.id), 'resume-admissions')
  assert.equal(await page.locator('#resume-button').isEnabled(), false)
  assert.equal(checkedChains.at(-1), 'quicknet')
  reportQuicknet('funded', '8', { drand: undefined, outpoint: refundedOutpoint, rejection: proofRejection })
  await refreshQuicknet()
  await checkPanel.getByText('The operator rejected the Quicknet signature scheme.', { exact: false }).waitFor()
  await page.locator('#quicknet-receipt summary').click()
  assert.equal(await page.locator('#quicknet-candidate').innerText(), proofRejection.candidateTxid)
  assert.match(await page.locator('#quicknet-rejection-detail').innerText(), /OP_CHECKSIGFROMSTACK at byte 229/)
  assert.match(await page.locator('#quicknet-ray').innerText(), new RegExp(proofRejection.rayId))
  const resumeProofAt = Date.now()
  const resumeOutpoint = 'ee'.repeat(32) + ':1'
  reportQuicknet('verified', '8', { outpoint: resumeOutpoint, fundedAt: resumeProofAt, expiresAt: resumeProofAt + 900_000 })
  await refreshQuicknet()
  const resumed = page.waitForResponse(item => item.url() === origin + '/api/admin/beacon/resume' && item.request().method() === 'POST')
  await page.locator('#resume-button').click()
  assert((await resumed).ok())
  assert.deepEqual(resumeCalls, [{ quicknetCheck: resumeOutpoint }])

  const primaryLink = page.getByRole('link', { name: 'Main pool' })
  const northLink = page.getByRole('link', { name: 'Pool north' })
  await primaryLink.waitFor()
  assert.equal(await primaryLink.getAttribute('aria-current'), 'page')
  assert.equal(await page.locator('#address').innerText(), wallet.address)
  await northLink.click()
  await page.waitForURL(origin + '/lanes/north/')
  await page.locator('#setup').waitFor()
  await northLink.waitFor()
  assert.equal(await northLink.getAttribute('aria-current'), 'page')
  assert.equal(await page.locator('#pool-label').innerText(), 'Pool north')
  assert.equal(await page.locator('#address').innerText(), northWallet.address)
  await page.locator('#settle').click()
  await page.getByText('Deposit settled. Transaction north-settlement').waitFor()
  await page.locator('#equity').fill('200000')
  assert.equal(await page.getByLabel('Batch liquidity transfers with wagers').isDisabled(), true)
  await review.click()
  assert.match(await page.locator('#review-summary').innerText(), /join wager batches/)
  await page.getByRole('button', { name: 'Fund vault' }).click()
  await page.getByText('Vault setup confirmed.').waitFor()
  assert.deepEqual(northCalls, [
    { action: 'settle', body: {} },
    { action: 'bootstrap', body: {
      name: 'Beacon Arcade', initialNavSats: '200000',
      beacon: { depositFeeBps: 50, withdrawalFeeBps: 75, games: 2, admissionProof: 1, atomicLiquidity: 1, drand: 'evmnet' },
    } },
  ])
  await page.getByRole('link', { name: 'Direct pool' }).click()
  await page.waitForURL(origin + '/lanes/direct/')
  await page.getByText(directWallet.address, { exact: true }).waitFor()
  await page.locator('#equity').fill('200000')
  await review.click()
  assert.match(await page.locator('#review-summary').innerText(), /funded and admitted in a single transaction/)
  await page.getByRole('button', { name: 'Fund vault' }).click()
  await page.getByText('Vault setup confirmed.').waitFor()
  assert.deepEqual(directCalls, [{
    name: 'Beacon Arcade', initialNavSats: '200000', quicknetCheck: directCheck.outpoint,
    beacon: { depositFeeBps: 50, withdrawalFeeBps: 75, games: 2, admissionProof: 1, atomicLiquidity: 1, drand: 'evmnet', directAdmission: 1 },
  }])
  await page.getByRole('link', { name: 'Direct · 2 vaults' }).click()
  await page.getByText(directWallet.address, { exact: true }).waitFor()
  await page.locator('#equity').fill('200000')
  await review.click()
  assert.match(await page.locator('#review-summary').innerText(), /settle in one call/)
  await page.getByRole('button', { name: 'Fund vault' }).click()
  await page.getByText('Vault setup confirmed.').waitFor()
  assert.deepEqual(pairedCalls, [{
    name: 'Direct', initialNavSats: '200000', quicknetCheck: directCheck.outpoint,
    beacon: { depositFeeBps: 50, withdrawalFeeBps: 75, games: 2, admissionProof: 1, atomicLiquidity: 1,
      drand: 'evmnet', directAdmission: 1, pairedDirect: 1, fastSettlement: 1 },
  }])
  pairedActive = true
  await page.reload()
  await page.getByRole('button', { name: 'Review retirement' }).click()
  await page.getByRole('dialog', { name: 'Confirm full withdrawal' }).waitFor()
  assert.match(await page.locator('#retirement-review').innerText(), /20,010 sats.*operator-direct-address.*20,000,000,000/)
  assert.deepEqual(retirementCalls, [])
  await page.getByRole('button', { name: 'Withdraw and retire' }).click()
  await page.getByRole('button', { name: 'Check saved withdrawal' }).click()
  await page.getByText('Both withdrawal outputs are confirmed.', { exact: false }).waitFor()
  assert.deepEqual(retirementCalls, ['retire', 'resume'].map(action => ({ action, revision: retirement.revision })))
  await page.getByRole('link', { name: 'Elastic · 4 vaults' }).click()
  await page.getByRole('button', { name: 'Create Elastic wallet' }).waitFor()
  assert.equal(await faucet.isVisible(), false)
  await page.getByRole('button', { name: 'Create Elastic wallet' }).click()
  await page.getByText('101,980 sats required', { exact: false }).waitFor()
  await faucet.waitFor()
  assert.equal(await faucetAmount.innerText(), '1,980 sats')
  assert.equal(await review.isEnabled(), false)
  elasticBalance = 101980
  await page.locator('#refresh').click()
  await review.click()
  assert.match(await page.locator('#review-summary').innerText(), /Four Direct vaults.*1,980 sats/)
  await page.getByRole('button', { name: 'Fund vault' }).click()
  await page.getByText('100,000 sats combined equity', { exact: false }).waitFor()
  await page.getByRole('button', { name: 'Close vault D' }).click()
  await page.getByRole('button', { name: 'Open vault D' }).click()
  await page.getByRole('button', { name: 'Resume automatic scaling' }).click()
  await page.getByText('Automatic', { exact: true }).waitFor()
  assert.deepEqual(elasticCalls, [
    ['/api/admin/provision', { confirm: 'elastic' }],
    ['/api/admin/beacon/bootstrap', { name: 'Elastic', initialNavSats: '100000', quicknetCheck: directCheck.outpoint,
      beacon: { ...pairedCalls[0].beacon, elasticDirect: 1 } }],
    ['/api/admin/beacon/scale', { mode: 'close', lane: 3 }],
    ['/api/admin/beacon/scale', { mode: 'open', lane: 3 }],
    ['/api/admin/beacon/scale', { mode: 'auto' }],
  ])
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await primaryLink.click()
  await page.waitForURL(origin + '/')
  await page.getByText(wallet.address, { exact: true }).waitFor()
  assert.equal(await page.locator('#pool-label').innerText(), 'Main pool')
  assert.equal(faucetCalls.length, 1)
  assert.deepEqual(errors, [])
  console.log('Verified EVMNET setup, proof selection by chain, retries, refunds, historical Quicknet resumption and operator dashboard controls with intercepted requests.')
} finally {
  await browser.close()
}

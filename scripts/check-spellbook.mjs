import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

// Exercise the actual npm archive as installed, including both module formats.
const require = createRequire(import.meta.url)
const receiptModule = 'arkade-coinflip/beacon-receipt'
const beforeReceipt = new Set(Object.keys(require.cache))
const clockModule = '@arkade-os/spellbook/quicknet-clock'
const drandClock = '@arkade-os/spellbook/drand-clock'
for (const api of [await import(drandClock), require(drandClock)]) {
  assert.equal(api.drandClock('evmnet').signatureBytes, 64)
  assert.equal(api.drandClock('quicknet').signatureBytes, 48)
  assert.equal(api.drandFundingWindow('quicknet', 1797074746000, { leadMs: 3000, minLifetimeSeconds: 0 }).round, 34757129)
}
assert.deepEqual(Object.keys(require.cache).filter(path => /bls12-381|bn254/.test(path)), [])
const marketModule = 'arkade-coinflip/beacon-market'
for (const clock of [await import(clockModule), require(clockModule)]) {
  assert.equal(clock.futureRound(1797074746, 3), 34757129)
  assert.equal(clock.timeOfRound(34757129), 1797074751)
  assert.equal(clock.roundAt(1797074751), 34757129)
  assert.equal(clock.quicknetOrderTiming(34757129, {}).settledAt, null)
}
assert.deepEqual(Object.keys(require.cache).filter(path => !beforeReceipt.has(path) && /@noble|@scure/.test(path)), [])
for (const market of [await import(marketModule), require(marketModule)]) {
  assert.equal(typeof market.sameFlipReceipt, 'function')
  assert.equal(market.gameForBet(0), 'coin')
  assert.equal(market.maxBeaconFundingStake([1000], 1000), 1000)
  assert.equal(market.settlementDelayed(34757129, 1797074763000), true)
}
assert.deepEqual(Object.keys(require.cache).filter(path => /bls12-381|beacon-receipt\.js$/.test(path)), [])
const receipt = {
  round: 34_740_468, slot: 0, edgeBps: 100, code: 1, roll: 34, stakeSats: 1000, payoutSats: 0,
  side: 'tails', result: 'heads',
  ticketHex: '0ac7bd9e1b9eb861ce57ec8d911d91142db33b2e7abc1d3e1933a7c3e8ca916ee803000001256c1c6b0086db974319aae26057295fea485ba31d',
  orderTxid: 'f4153ef0a1b1ba7e675d0ea6b40dad933828cdda6c690aad93d223e9b858d9f7',
  txid: 'cf8fed796ab9d1756d9bab26f5ea4c41a15376c0aedaec990cf9bdac99cff529',
  signature: '8479b599b87c4313dce6768e8a04a84710a0f15091ef6f452790f39d43427cf3a088217f15c7a8dec98cd675747ccc35',
  randomness: '45b4da8373d1efa946021d6d501f6896e3f0f0b16e8e098f7e70fbeae6824d7b',
}
for (const market of [await import(marketModule), require(marketModule)]) {
  assert(market.sameFlipReceipt(receipt, { ...receipt }))
  for (const [field, value] of Object.entries(receipt)) {
    const changed = typeof value === 'string' ? value + 'x' : value + 1
    assert(!market.sameFlipReceipt(receipt, { ...receipt, [field]: changed }), 'Unchecked receipt field: ' + field)
  }
}
const receiptApis = [await import(receiptModule), require(receiptModule)]
for (const { verifyFlipReceipt, verifyTableReceipt } of receiptApis) {
  assert.equal(verifyTableReceipt(receipt, 100), true)
  assert.equal(verifyTableReceipt(receipt, 101), false)
  assert.equal(verifyTableReceipt({ ...receipt, txid: 'missing' }, 100), false)
  assert.equal(verifyFlipReceipt(receipt), true)
  for (const change of [{ roll: 35 }, { stakeSats: 999 }, { payoutSats: 1 }, { signature: '00' + receipt.signature.slice(2) }]) {
    assert.equal(verifyFlipReceipt({ ...receipt, ...change }), false)
  }
}
const receiptDependencies = Object.keys(require.cache).filter(path => !beforeReceipt.has(path))
assert.ok(receiptDependencies.some(path => path === require.resolve(receiptModule)))
assert.ok(receiptDependencies.some(path => path === require.resolve(marketModule)))
assert.deepEqual(receiptDependencies.filter(path => /[\\/]@arkade-os[\\/]sdk[\\/]|[\\/]dist[\\/](?:artifact[\\/]|beacon-vault\.js$)/.test(path)), [])
assert.equal(require('arkade-coinflip/beacon-vault').verifyFlipReceipt, receiptApis[1].verifyFlipReceipt)

const name = '@arkade-os/spellbook'
const entrypoints = {
  vault: ['vaultBalance', 'vaultProRata', 'assertVaultControl', 'assertVaultSupply', 'composeVaultTransitions', 'advanceVaultSubmission'],
  drand: ['createDrandVerifier', 'verifyStoredDrandProof'],
  'drand-clock': ['drandClock', 'drandProofUrl', 'drandFundingWindow', 'drandAdmissionWindow', 'parseDrandProofRecord'],
  'elastic-vault': ['encodeLiquidityOrder', 'decodeLiquidityOrder', 'quoteElasticLiquidityOrder', 'quoteElasticPartialFill', 'quoteElasticScale', 'planElasticVault', 'orderElasticMoves', 'elasticEquity'],
  quicknet: ['verifyQuicknet', 'verifyStoredQuicknetProof', 'createQuicknetVerifier', 'deriveQuicknetDraw', 'fetchRound', 'QuicknetProofUnavailableError', 'quicknetOrderTiming', 'waitForQuicknetRound'],
  'txid-reader': ['createTxidBatchReader', 'withTxidPrefetch'],
  'token-vault': ['quoteVaultDeposit', 'quoteVaultWithdrawal', 'summarizeVaultActivity', 'assertVaultActivityTotals', 'vaultSharePerformance', 'traceVaultLineage', 'pinVaultLineage', 'quoteVaultPosition'],
  'beacon-order': ['encodeBeaconTicket', 'decodeBeaconTicket', 'encodeBeaconBatch', 'decodeBeaconBatch', 'identifyBeaconAdmission', 'planBeaconSettlement', 'assertBeaconSettlement', 'createTxidBatchReader'],
  renewal: ['renewalSchedule', 'registerExecutorRenewals', 'buildExecutorRenewalTemplate', 'traceRenewalChain', 'traceRenewalOrigin'],
  funding: ['selectFunding', 'maxFundingAmount'],
  odds: ['quoteFixedOdds', 'maxFixedOddsStake', 'fixedOddsEquityRange', 'minFixedOddsWins', 'summarizeWagerBatch', 'selectWagerBatch', 'selectWagerBatchFromPages'],
}
for (const [path, primitives] of Object.entries(entrypoints)) {
  const id = name + '/' + path
  for (const api of [await import(id), require(id)]) {
    for (const key of primitives) assert.equal(typeof api[key], 'function', id + '.' + key)
    if (path === 'drand') {
      assert.equal(api.createDrandVerifier('quicknet').verify(receipt.round, receipt.signature), true)
      assert.equal(api.createDrandVerifier('evmnet').verify(receipt.round, receipt.signature), false)
    }
    if (path === 'elastic-vault') {
      const bank = { phase: 'idle', navSats: 100_000n, supply: 100_000n, activeCount: 0 }
      const slots = Array.from({ length: 4 }, () => ({ phase: 'idle', ready: true, navSats: 0n }))
      const plan = api.planElasticVault(bank, slots, [true, true, true, true])
      assert.deepEqual(plan, { action: 'scale', lane: 0, amount: 20_000n, draining: false })
      assert.deepEqual(api.quoteElasticScale(bank, slots[plan.lane], plan.amount), { bankNav: 80_000n, slotNav: 20_000n, activeCount: 1 })
      // The pinned package must compare output indices even when activation created every head.
      const tips = [0, 2, 3, 4, 5].map(vout => ({ txid: 'ab'.repeat(32), vout }))
      const treasury = { ...bank, outpoint: tips[0] }
      const games = slots.map((slot, i) => ({ ...slot, outpoint: tips[i + 1] }))
      assert.deepEqual(api.elasticEquity(treasury, games, 4, tips), { navSats: bank.navSats, supply: bank.supply })
      assert.equal(api.elasticEquity(treasury, games, 4, [...tips.slice(0, 4), tips[1]]), undefined)
      assert.equal(api.elasticEquity(treasury, games, 4, [{ ...tips[0], txid: 'cd'.repeat(32) }, ...tips.slice(1)]), undefined)
    }
    if (path === 'txid-reader') {
      const ids = Array.from({ length: 11 }, (_, i) => i.toString(16).repeat(64))
      let active = 0, peak = 0, batches = 0
      const read = api.createTxidBatchReader(async group => {
        assert(group.length <= 2)
        peak = Math.max(peak, ++active)
        batches++
        await Promise.resolve()
        active--
        return group.toReversed()
      }, id => id, 2, 3)
      assert.deepEqual(await Promise.all([...ids, ids[8]].map(read)), [...ids, ids[8]])
      assert.equal(peak, 3)
      assert.equal(batches, 6)
      assert.deepEqual(await read.requireAll(ids), ids)
      assert.equal(batches, 12)
      await assert.rejects(read.requireAll([ids[0], ids[0]]), /Duplicate transaction/)
      assert.equal(batches, 12)
      const scoped = await api.withTxidPrefetch(read, ids.slice(0, 2), async lookup => {
        assert.equal(await lookup(ids[0]), ids[0])
        assert.equal(await lookup(ids[1]), ids[1])
        return lookup(ids[0])
      })
      assert.equal(scoped, ids[0])
      assert.equal(batches, 13)
      assert.equal(await read(ids[0]), ids[0])
      assert.equal(batches, 14)
    }
    if (path === 'quicknet') {
      const observed = api.quicknetOrderTiming(34757129, {
        order: new Date('2026-12-12T11:25:42Z'), admission: new Date('2026-12-12T11:25:46Z'),
      })
      assert.equal(observed.drawAt, 1797074751)
      assert.equal(observed.orderToAdmissionSec, 4)
      assert.equal(observed.admissionToDrawSec, 5)
      assert.equal(observed.orderToSettlementSec, null)
    }
    if (path === 'renewal') {
      const result = api.renewalSchedule({ expiresAt: 1797556616000, beforeExpirySeconds: 7200, fallbackDelaySeconds: 600 })
      assert.deepEqual(result, { kind: 'time', expiresAt: 1797556616000, opensAt: 1797549416000, fallbackAt: 1797550016000 })
      const stop = new AbortController()
      const never = { getInfo: () => new Promise(() => {}) }
      const attempt = api.registerExecutorRenewals({
        network: 'regtest', operatorKey: new Uint8Array(32), registry: never, executor: never, signal: stop.signal,
      }, {})
      stop.abort(new Error('registration stopped'))
      await assert.rejects(attempt, /registration stopped/)
      const pool = require('arkade-coinflip')
      assert.deepEqual(pool.poolRenewalSchedule({ expiresAt: result.expiresAt, expiresAtHeight: null, recoveryMarginSeconds: 2400 }), result)
    }
    if (path === 'odds') {
      const limits = { maxOrders: 6, capacitySats: 900000, exposureSats: 20000 }
      const ticket = { stakeSats: 500, payoutSats: 990 }
      assert.deepEqual(api.summarizeWagerBatch([ticket], limits), {
        count: 1, stakeSats: 500, maxPayoutSats: 990, maxLossSats: 490, exposureSats: 500,
      })
      assert.throws(() => api.summarizeWagerBatch([ticket], { ...limits, exposureSats: 499 }), /exposure/i)
    }
    if (path === 'token-vault') {
      const [seed, commitment, renewed, tip] = ['11', '22', '33', '44'].map(s => s.repeat(32))
      const chain = [
        { txid: tip, value: 1100, isPreconfirmed: true },
        { txid: seed, value: 1000, settledBy: commitment },
        { txid: renewed, value: 1000, commitmentTxIds: [commitment], arkTxId: tip },
      ]
      const ordered = api.traceVaultLineage(chain, seed, tip)
      assert.deepEqual(ordered.map(c => c.txid), [seed, renewed, tip])
      const pin = api.pinVaultLineage(ordered.slice(0, 2))
      assert.equal(pin.version, 1)
      assert.equal(pin.matchesPrefix(ordered), true)
      assert.equal(pin.matchesPrefix([{ ...ordered[0], arkTxId: renewed }, ...ordered.slice(1)]), false)
      assert.equal(pin.matchesPrefix(ordered.slice(0, 1)), false)
      assert.throws(() => api.traceVaultLineage(chain.slice(0, 2), seed, tip))
      const totals = api.summarizeVaultActivity([
        { navSats: 100000n, supply: 100000n, lockedStakeSats: 0n },
        { navSats: 100000n, supply: 100000n, lockedStakeSats: 500n },
      ], { depositFeeBps: 50, withdrawalFeeBps: 75 })
      api.assertVaultActivityTotals(totals, 100000n)
      const holder = api.quoteVaultPosition(10_000n, 10_000n, [{ shares: 2500n, costSats: 2400n }], 75)
      assert.equal(holder.ownershipPpm, 250000n)
      assert.equal(holder.payoutSats, 2481n)
      assert.equal(holder.pnlSats, 81n)
      assert.equal(api.quoteVaultPosition(100n, 100n, [{ shares: 10n }]).pnlSats, undefined)
      const performance = api.vaultSharePerformance(
        { navSats: 100000n, supply: 100000000000n }, { navSats: 198000n, supply: 200000000000n }, 1000000n,
      )
      assert.deepEqual(performance, { openingMicrosats: 1000000n, currentMicrosats: 990000n, changePpm: -10000n, direction: -1 })
      assert.throws(() => api.assertVaultActivityTotals(totals, 100500n), /equity/)
    }
  }
}
// Published proof for the pinned Quicknet chain, round 34739869.
const proofRound = 34_739_869
const proofSignature = 'b4e8d7936bbd0a2b935855bc4bff29855c95ad2e4ec86d19474f959e518af12227cbf88be4cdd70c22d7752ed4e22438'
const proofRandomness = 'b094366724aaa3f95d3d5ece2e7734615fed4a115bf3ba75510cdada9e30d6ce'
const quicknetId = name + '/quicknet'
const program = name => JSON.parse(readFileSync(new URL('../packages/lib/src/artifact/' + name + '.json', import.meta.url), 'utf8'))
const checkedVault = program('beacon_arcade_checked')
const fundedVault = program('beacon_arcade')
const otherLeaves = artifact => artifact.functions.filter(fn => fn.name !== 'admit')
assert.deepEqual(otherLeaves(checkedVault), otherLeaves(fundedVault))
const admission = checkedVault.functions.find(fn => fn.name === 'admit').arkade.asm
const settlement = checkedVault.functions.find(fn => fn.name === 'settle').arkade.asm
const atomicVault = program('beacon_arcade_atomic')
for (const leaf of otherLeaves(checkedVault)) {
  assert.deepEqual(atomicVault.functions.find(fn => fn.name === leaf.name), leaf)
}
const atomicAdmission = atomicVault.functions.find(fn => fn.name === 'admit').arkade.asm
const probe = admission.indexOf('34757129')
assert(probe >= 0)
assert.equal(admission.filter(op => op === 'OP_CHECKSIGFROMSTACK').length, 1)
const key = settlement.find(op => /^0x13[0-9a-f]{192}$/.test(op))
assert(key && admission.includes(key))
assert(atomicAdmission.includes(key))
assert.equal(atomicAdmission.filter(op => op === 'OP_CHECKSIGFROMSTACK').length, 1)
assert.equal(atomicAdmission[atomicAdmission.indexOf('34757129') + 1], admission[probe + 1])
assert.equal((await import(quicknetId)).verifyQuicknet(34757129, admission[probe + 1].slice(2)), true)

for (const { createQuicknetVerifier, verifyStoredQuicknetProof, fetchRound: fetchOnce, waitForQuicknetRound, QuicknetProofUnavailableError, QUICKNET } of [await import(quicknetId), require(quicknetId)]) {
  const { verify, fetchRound, readRound } = createQuicknetVerifier(2)
  const relay = 'https://fixture.invalid'
  const requests = []
  const remote = await fetchRound(proofRound, {
    relays: [relay],
    retryNotFound: true,
    fetch: async url => {
      requests.push(url)
      if (requests.length === 1) return new Response(null, { status: 404 })
      return Response.json({ round: proofRound, signature: proofSignature, randomness: 'untrusted' })
    },
  })
  const roundUrl = `${relay}/${QUICKNET.chainHash}/public/${proofRound}`
  assert.deepEqual(requests, [roundUrl, roundUrl])
  assert.deepEqual(remote, { round: proofRound, signature: proofSignature, randomness: proofRandomness })
  const disconnected = { relays: [relay], fetch: async () => { throw new Error('no relay') } }
  let json
  const proofStore = {
    load: async () => JSON.parse(json),
    save: async proof => { json = JSON.stringify(proof) },
  }
  const recovered = await readRound(proofRound, { ...disconnected, proofStore })
  assert.deepEqual(verifyStoredQuicknetProof(proofRound, JSON.parse(json)), remote)
  assert.equal(verifyStoredQuicknetProof(proofRound + 1, JSON.parse(json)), undefined)
  const proofRecord = { ...JSON.parse(json), randomness: 'ignore' }
  assert.deepEqual(await waitForQuicknetRound(proofRound, { ...disconnected, proofRecord }), remote)
  await assert.rejects(waitForQuicknetRound(proofRound + 1, { ...disconnected, proofRecord }), QuicknetProofUnavailableError)
  const cold = createQuicknetVerifier()
  assert.deepEqual(await cold.readRound(proofRound, { ...disconnected, proofStore }), remote)
  json = JSON.stringify({ ...JSON.parse(json), signature: '00'.repeat(48) })
  await assert.rejects(createQuicknetVerifier().readRound(proofRound, { ...disconnected, proofStore }),
    QuicknetProofUnavailableError)
  assert.deepEqual(recovered, remote)
  recovered.signature = '00'.repeat(48)
  assert.deepEqual(await readRound(proofRound, disconnected), remote)
  await assert.rejects(readRound(proofRound + 1, disconnected), QuicknetProofUnavailableError)
  await assert.rejects(readRound(proofRound, { signal: AbortSignal.abort(new Error('stopped')) }), /stopped/)
  assert.deepEqual(await waitForQuicknetRound(proofRound, {
    relays: [relay], maxWaitMs: 0,
    fetch: async url => {
      assert.equal(url, roundUrl)
      return Response.json({ round: proofRound, signature: proofSignature, randomness: '00'.repeat(32) })
    },
  }), remote)
  assert.equal(Number.parseInt(remote.randomness.slice(0, 2), 16) % 64, 48)
  const proofBytes = Uint8Array.from(Buffer.from(proofSignature, 'hex'))
  assert.equal(verify(proofRound, proofSignature), true)
  assert.equal(verify(proofRound, proofBytes), true)
  assert.equal(verify(proofRound, proofSignature.toUpperCase()), true)
  assert.equal(verify(proofRound + 1, proofSignature), false)
  proofBytes[30] ^= 1
  assert.equal(verify(proofRound, proofBytes), false)
  assert.equal(verify(proofRound, proofSignature), true)
  for (const fetchProof of [fetchOnce, fetchRound, waitForQuicknetRound]) {
    const options = { relays: [relay], fetch: async () => new Response(null, { status: 503 }) }
    await assert.rejects(fetchProof(proofRound, options),
      error => error instanceof QuicknetProofUnavailableError && error.round === proofRound)

    const caller = new AbortController()
    const reason = new Error('Caller canceled the draw')
    const canceled = fetchProof(proofRound, {
      ...options,
      signal: caller.signal,
      fetch: async () => {
        caller.abort(reason)
        return new Response(null, { status: 503 })
      },
    })
    await assert.rejects(canceled, error => error === reason)
  }
}

const book = await import(name)
const common = require(name)
for (const key of ['DIA', 'Quicknet', 'Evmnet', 'TokenVault', 'ElasticBank', 'ElasticLiquidity', 'ElasticPartialBank', 'ElasticPartialLiquidity', 'BeaconBatch', 'BeaconMember', 'BeaconOrder']) {
  const { path, files } = book[key]
  assert.deepEqual(Object.keys(book[key]), Object.keys(common[key]))
  for (const [field, value] of Object.entries(book[key])) {
    if (typeof value === 'function') assert.equal(typeof common[key][field], 'function')
    else assert.deepEqual(value, common[key][field])
  }
  const source = readFileSync(new URL('../node_modules/' + path, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  assert.equal(files[path], source, key + ' source and compiler imports disagree')
}
const tokenVaultId = name + '/token-vault'
for (const { quoteVaultDeposit, quoteVaultWithdrawal, summarizeVaultActivity } of [
  await import(tokenVaultId), require(tokenVaultId),
]) {
  const fees = { depositFeeBps: 50, withdrawalFeeBps: 75 }
  const seed = { navSats: 100_000n, supply: 1_000_000n, lockedStakeSats: 0n }
  const deposit = quoteVaultDeposit(seed.navSats, seed.supply, 25_000n, fees.depositFeeBps)
  const deposited = { navSats: deposit.nextNavSats, supply: deposit.nextSupply, lockedStakeSats: 0n }
  const admitted = { ...deposited, lockedStakeSats: 1_500n }
  const settled = { ...deposited, navSats: 124_800n }
  const withdrawal = quoteVaultWithdrawal(settled.navSats, settled.supply, settled.supply / 5n, fees.withdrawalFeeBps)
  const withdrawn = { navSats: withdrawal.nextNavSats, supply: withdrawal.nextSupply, lockedStakeSats: 0n }
  const pending = { ...withdrawn, lockedStakeSats: 500n }
  const { events, ...totals } = summarizeVaultActivity([
    seed, deposited, admitted, { ...admitted }, settled, withdrawn, pending,
  ], fees)
  assert.deepEqual(totals, {
    initialSats: 100_000n, depositsSats: 25_000n, withdrawalsSats: 24_772n, feesSats: 313n,
    stakedSats: 1_500n, paidSats: 1_700n, gamePnlSats: -200n, lockedStakeSats: 500n,
  })
  assert.deepEqual(events.map(({ kind, index }) => [kind, index]), [
    ['seed', 0], ['deposit', 1], ['admission', 2], ['renewal', 3],
    ['settlement', 4], ['withdrawal', 5], ['admission', 6],
  ])
  assert.deepEqual(events[4], {
    kind: 'settlement', index: 4, amountSats: -200n, feeSats: 0n, stakeSats: 1_500n, payoutSats: 1_700n,
  })
  assert.throws(() => summarizeVaultActivity([seed, { ...deposited, supply: deposited.supply + 1n }], fees))
}

const beaconOrderId = name + '/beacon-order'
const beaconOrderEsm = await import(beaconOrderId)
const beaconOrderCjs = require(beaconOrderId)
const { encodeBeaconTicket } = beaconOrderEsm
const ticket = encodeBeaconTicket(Uint8Array.of(81, 32, ...new Uint8Array(32)), 900, 2, 1_800_000_000, new Uint8Array(16))
const { decodeBeaconTicket } = beaconOrderCjs
assert.equal(decodeBeaconTicket(ticket).stakeSats, 900)

const taprootScript = byte => Uint8Array.of(81, 32, ...new Uint8Array(32).fill(byte))
const funded = { script: taprootScript(0x11), amount: 30_000n }
for (const { identifyBeaconAdmission } of [beaconOrderEsm, beaconOrderCjs]) {
  const ids = [1, 2].map(n => new Uint8Array(32).fill(n))
  const checkpoints = ids.map(txid => ({
    inputsLength: 1,
    getInput: () => ({ txid, index: 0, witnessUtxo: { script: funded.script, amount: 900n } }),
  }))
  const copies = [ticket, ticket.slice()]
  assert.deepEqual(identifyBeaconAdmission(copies, ticket, ids[1], funded.script, checkpoints),
    { slot: 1, stakeSats: 900, code: 2 })
  assert.throws(() => identifyBeaconAdmission(copies, ticket, ids[0], funded.script, [checkpoints[0], checkpoints[0]]))
  assert.throws(() => identifyBeaconAdmission(copies, ticket, ids[1], taprootScript(0x12), checkpoints))
}
const [first, losing, last] = [0x22, 0x33, 0x44].map(taprootScript)
const settlementSlots = [
  { script: first, stake: 750, payoutSats: 3_975n },
  { script: losing, stake: 900, payoutSats: 0n },
  { script: last, stake: 500, payoutSats: 2_500n },
].map(({ script, stake, payoutSats }, slot) => ({
  ticket: encodeBeaconTicket(script, stake, slot, 1_800_000_000, new Uint8Array(16).fill(slot)),
  payoutSats,
}))
const settlementOutputs = [
  { script: funded.script, amount: 23_525n },
  { script: first, amount: 3_975n },
  { script: last, amount: 2_500n },
]
for (const { planBeaconSettlement, assertBeaconSettlement } of [beaconOrderEsm, beaconOrderCjs]) {
  const [continuation, firstWinner, lastWinner] = settlementOutputs
  assert.deepEqual(planBeaconSettlement(funded, settlementSlots, 6), settlementOutputs)
  assertBeaconSettlement(funded, settlementSlots, 6, settlementOutputs)
  assert.throws(() => assertBeaconSettlement(funded, settlementSlots, 6, [
    continuation, { ...firstWinner, script: last }, { ...lastWinner, script: first },
  ]))
  assert.throws(() => assertBeaconSettlement(funded, settlementSlots, 6, [
    { ...continuation, amount: 23_526n }, firstWinner, lastWinner,
  ]))
}

for (const { createTxidBatchReader } of [beaconOrderEsm, beaconOrderCjs]) {
  const first = { txid: receipt.orderTxid, vout: 0, spent: false }
  const second = { txid: '22'.repeat(32), vout: 0, spent: true }
  const missing = { txid: '33'.repeat(32), vout: 0, spent: false }
  const indexed = new Map([[first.txid, first], [second.txid, second]])
  const batches = []
  const started = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const read = createTxidBatchReader(async ids => {
    batches.push([...ids])
    started.resolve()
    await reply.promise
    return [...ids].reverse().map(txid => indexed.get(txid)).filter(Boolean)
  }, output => output.txid, 3)

  const pending = [read(first.txid), read(second.txid), read(missing.txid)]
  await started.promise
  const repeated = read(first.txid)
  reply.resolve()
  assert.deepEqual(await Promise.all([...pending, repeated]), [first, second, undefined, first])
  assert.equal(batches.length, 1)
  assert.equal(batches[0].length, 3)
  assert.deepEqual(new Set(batches[0]), new Set([first.txid, second.txid, missing.txid]))

  const spent = { ...first, spent: true }
  indexed.set(first.txid, spent)
  indexed.set(missing.txid, missing)
  assert.deepEqual(await Promise.all([read(first.txid), read(missing.txid)]), [spent, missing])
  assert.equal(batches.length, 2)
}

// A staged subscription token keeps its subscriber commitment across renewal.
const { traceRenewalChain } = await import('@arkade-os/spellbook/renewal')
const { traceRenewalOrigin } = require('@arkade-os/spellbook/renewal')
const subscription = {
  txid: '11'.repeat(32),
  vout: 0,
  value: 330,
  script: '5120' + '22'.repeat(32),
  assets: [{ assetId: '33'.repeat(32) + ':0', amount: 25n }],
  commitmentTxIds: [],
  settledBy: '44'.repeat(32),
  subscriber: 'ada',
}
const renewed = {
  ...subscription,
  txid: '55'.repeat(32),
  commitmentTxIds: [subscription.settledBy],
  settledBy: undefined,
  renewal: true,
}
const sameSubscriber = (candidate, previous) => candidate.subscriber === previous.subscriber
const isRenewal = coin => coin.renewal === true
const history = [renewed, subscription]
const latest = await traceRenewalChain(subscription, history, sameSubscriber)
assert.equal(latest, renewed)
assert.equal(await traceRenewalOrigin(latest, history, isRenewal, sameSubscriber), subscription)
assert.equal(await traceRenewalChain(subscription, [subscription], sameSubscriber), undefined)
assert.equal(await traceRenewalOrigin(latest, [renewed], isRenewal, sameSubscriber), undefined)

const oddsId = name + '/odds'
const oddsEsm = await import(oddsId)
const oddsCjs = require(oddsId)
// A 37-outcome draw pays 6,313 sats for 700 sats at four winning outcomes.
// The pool must reserve 5,613 sats and keep room for 700 sats of incoming stake.
const draw = { outcomes: 37, edgeBps: 250 }
for (const { fixedOddsEquityRange, minFixedOddsWins } of [oddsEsm, oddsCjs]) {
  const fourWins = { ...draw, wins: 4 }
  assert.deepEqual(fixedOddsEquityRange(700, fourWins, 1250, 46000), {
    minEquitySats: 44904, maxEquitySats: 45300,
  })
  assert.deepEqual(fixedOddsEquityRange(700, fourWins, 1250, 45604), {
    minEquitySats: 44904, maxEquitySats: 44904,
  })
  assert.equal(fixedOddsEquityRange(700, fourWins, 1250, 45603), undefined)
  // With a 2,000-sat budget, nine winning outcomes pay 2,805 sats and ten pay 2,525.
  assert.equal(minFixedOddsWins(700, draw, 2000, 700), 10)
  assert.equal(minFixedOddsWins(700, draw, 2000, 699), undefined)
  assert.equal(minFixedOddsWins(700, draw, 699, 700), undefined)
}
const { quoteFixedOdds, selectWagerBatch: selectBatchEsm, selectWagerBatchFromPages: selectPagesEsm } = oddsEsm
const { selectWagerBatch: selectBatchCjs, selectWagerBatchFromPages: selectPagesCjs } = oddsCjs
const quoted = (id, stakeSats, outcomes) => ({
  id,
  stakeSats,
  exposureSats: quoteFixedOdds(stakeSats, { outcomes, wins: 1, edgeBps: 50 }).exposureSats,
})
const queue = [
  quoted('oldest', 750, 2), quoted('high-exposure', 1600, 4),
  quoted('first', 900, 2), quoted('second', 875, 2), quoted('third', 825, 2),
]
for (const select of [selectBatchEsm, selectBatchCjs]) {
  const limits = { maxOrders: 3, capacitySats: 2525, exposureSats: 5518 }
  assert.deepEqual(select(queue, limits), [queue[0], queue[2], queue[3]])
  assert.deepEqual(select(queue, { ...limits, capacitySats: 2475 }), [queue[0], queue[2], queue[4]])
  assert.deepEqual(select(queue, { ...limits, exposureSats: 2499 }), [queue[0], queue[2], queue[4]])
}
const pagedQueue = [1, 8, 2, 2, 1].map((stakeSats, index) => ({
  id: String(index),
  stakeSats,
  exposureSats: stakeSats,
}))
const pageLimits = { maxOrders: 3, capacitySats: 10, exposureSats: 10 }
const preferred = [pagedQueue[0], pagedQueue[1], pagedQueue[4]]
for (const select of [selectPagesEsm, selectPagesCjs]) {
  async function* completePage() {
    yield preferred
    throw new Error('Unnecessary page read after filling the batch in queue order')
  }
  assert.deepEqual(await select(completePage(), pageLimits), preferred)
  assert.deepEqual(await select([pagedQueue.slice(0, 4)], pageLimits), [pagedQueue[0], ...pagedQueue.slice(2, 4)])
  assert.deepEqual(await select([pagedQueue.slice(0, 4), pagedQueue.slice(4)], pageLimits), preferred)
}
console.log('Verified standalone Arcade receipts, Spellbook ESM and CommonJS, drand, Elastic vaults, tickets, settlement outputs, batched index reads, renewal history, fixed-odds capacity, paged batch selection and eleven compiler sources')

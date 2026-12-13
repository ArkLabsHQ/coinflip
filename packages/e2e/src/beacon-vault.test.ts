import Database from 'better-sqlite3'
import { BEACON_SCHEMA, POOL_SCHEMA } from 'arkade-coinflip-server'
import { OfflineReceipts } from 'arkade-coinflip-server/dist/beacon/offline-receipts.js'
import { arkade, SingleKey, type Wallet } from '@arkade-os/sdk'
import { bootstrapPool, createPoolGameVault, readPoolGamePosition, renewPool, type PoolBootstrapJournal, type PoolRenewalJournal } from 'arkade-coinflip/dist/pool-game-vault'
import { buildBeaconAdmission, buildBeaconSettlement, discoverBeaconOrders, executeBeaconStep, recoverBeaconReceipt, refundExpiredBeaconOrder, stageBeaconOrder, verifyFlipReceipt } from 'arkade-coinflip/dist/beacon-vault'
import { QUICKNET, fetchRound, futureRound, timeOfRound } from 'arkade-coinflip/dist/beacon'
import { waitForIndexedResult, waitForVaultHead } from './test-helpers/await-beacon-index'
import { createTestWallet, fundWallet, regtest, sleep } from './helpers'

it('settles independent funded tickets with one Quicknet proof, replays receipts and refunds an unfilled order', async () => {
  const url = regtest.ark
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(url).hostname)
  const store = new Database(':memory:')
  const wallets: Wallet[] = []
  const clients: arkade.Arkade[] = []
  try {
    for (const sats of [200000, 50000, 50000]) {
      const wallet = await createTestWallet(SingleKey.fromRandomBytes())
      wallets.push(wallet)
      expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
      await fundWallet(wallet, sats)
      clients.push(await arkade.Arkade.connect({ arkade: wallet.arkProvider, indexer: wallet.indexerProvider, network: wallet.network }))
    }
    const [founder, a, b] = wallets
    const [keeper] = clients
    let journal: PoolBootstrapJournal | undefined
    const { descriptor, snapshot } = await bootstrapPool(founder, {
      name: 'Quicknet regtest', network: 'regtest', operatorUrl: url, initialNavSats: '100000',
      operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000, beacon: { games: 2, depositFeeBps: 25, withdrawalFeeBps: 25 },
    }, { load: async () => journal, save: async j => { journal = structuredClone(j) } })
    store.exec(POOL_SCHEMA).exec(BEACON_SCHEMA)
    store.prepare("INSERT INTO arcade_bootstrap(id, status, descriptor_json, request_json, created_at) VALUES(1, 'ready', ?, '{}', 0)").run(JSON.stringify(descriptor))
    const history = new OfflineReceipts(url)
    const offline = (order: string) => history.lookup({
      get: async <T>(sql: string, params: unknown[] = []) => store.prepare(sql).get(...params) as T | undefined,
    }, order)
    const vault = createPoolGameVault(keeper, descriptor)
    const head = (expected: { txid: string; vout: number }) =>
      waitForVaultHead(() => readPoolGamePosition(vault, descriptor, founder.indexerProvider), expected)
    const receiptFor = (client: arkade.Arkade, order: string) =>
      waitForIndexedResult(`receipt for ${order}`, () => recoverBeaconReceipt(client, descriptor, order))
    const idle = await head(snapshot.outpoint)
    expect(idle.state.navSats).toBe(100000n)
    const ids = await Promise.all([stageBeaconOrder(a, clients[1], descriptor, 2000, 'heads', async () => {}),
      stageBeaconOrder(b, clients[2], descriptor, 3500, 'tails', async () => {})])
    for (let i = 0; i < 2; i++) {
      ids.push(...await Promise.all([stageBeaconOrder(a, clients[1], descriptor, 700, 'tails', async () => {}),
        stageBeaconOrder(b, clients[2], descriptor, 800, 'heads', async () => {})]))
    }
    const orders = await discoverBeaconOrders(keeper, descriptor)
    expect(orders).toHaveLength(6)
    // Exercise the original public policy on real regtest coins. The operator stays on loopback.
    const recovery = { ...descriptor, network: 'mutinynet' }
    expect((await executeBeaconStep(keeper, recovery, { recoveryOnly: false })).action).toBe('waiting')
    expect((await head(snapshot.outpoint)).coin.txid).toBe(snapshot.outpoint.txid)
    const stale = futureRound(Math.floor(Date.now() / 1000) - 30, 0)
    await expect(buildBeaconAdmission(keeper, descriptor, idle, orders, stale).send()).rejects.toThrow()
    const step = await executeBeaconStep(keeper, descriptor)
    expect(step.action).toBe('admitted')
    const accepted = await head({ txid: step.txid!, vout: 0 })
    let fundedOutpoint = { txid: accepted.coin.txid, vout: accepted.coin.vout }
    expect(accepted.state.phase).toBe('funded')
    expect(accepted.coin.value).toBe(108830)
    expect(accepted.state.navSats).toBe(100000n)
    expect(() => buildBeaconSettlement(keeper, descriptor, accepted, '00'.repeat(48))).toThrow()
    if (process.env.BEACON_TEST_RENEWAL === '1') {
      let renewal: PoolRenewalJournal | undefined
      const renewed = await renewPool(b, descriptor, {
        load: async () => renewal, save: async j => { renewal = structuredClone(j) },
      })
      expect(renewed.snapshot.batch).toEqual(accepted.state.batch)
      expect(renewed.nextHead.txid).not.toBe(accepted.coin.txid)
      fundedOutpoint = renewed.nextHead
    }
    const queued = await stageBeaconOrder(a, clients[1], descriptor, 1000, 'heads', async () => {}, 4)
    const time = timeOfRound(accepted.state.batch!.round)
    await sleep(Math.max(5000, time * 1000 - Date.now() + 1400))
    const unavailable = { fetch: async () => new Response(null, { status: 503 }) }
    expect((await executeBeaconStep(keeper, recovery, unavailable)).action).toBe('refunded')
    expect(await receiptFor(keeper, queued)).toBe('refunded')
    expect((await head(fundedOutpoint)).state.batch).toEqual(accepted.state.batch)
    const round = accepted.state.batch!.round
    const { signature } = await fetchRound(round, { retryNotFound: true })
    const saveProof = store.prepare('INSERT OR REPLACE INTO beacon_proof VALUES(1,1,?,?,?)')
    saveProof.run(QUICKNET.chainHash, round, '00'.repeat(48))
    const pending = await offline(ids[0])
    expect(pending.status === 'pending' && pending.timeline?.drawProof).toBeUndefined()
    saveProof.run(QUICKNET.chainHash, round, signature)
    await expect(offline(ids[0])).resolves.toMatchObject({ status: 'pending',
      admission: { orderTxid: ids[0], round }, timeline: { headTxid: fundedOutpoint.txid,
        drawProof: { version: 1, chainHash: QUICKNET.chainHash, round, signature } } })
    await expect(executeBeaconStep(keeper, descriptor, unavailable)).rejects.toThrow(/No verified Quicknet proof/)
    const result = await executeBeaconStep(keeper, recovery)
    expect(result.action).toBe('settled')
    expect(result.receipts).toHaveLength(6)
    expect(result.receipts!.map(r => r.orderTxid).sort()).toEqual([...ids].sort())
    for (const receipt of result.receipts!) {
      expect(verifyFlipReceipt(receipt)).toBe(true)
      expect(verifyFlipReceipt({ ...receipt, payoutSats: receipt.payoutSats + 1 })).toBe(false)
      expect(await receiptFor(clients[1], receipt.orderTxid)).toEqual(receipt)
    }
    if (process.env.BEACON_TEST_RENEWAL === '1') {
      // Feed an independent receipt reader a snapshot with the renewed vault still missing.
      const reader = clients[1], indexer = reader.indexer!
      const script = Buffer.from(vault.pkScript).toString('hex')
      const fetchVtxos = indexer.getVtxos.bind(indexer)
      let omitSuccessor = true, scans = 0
      const spy = jest.spyOn(indexer, 'getVtxos').mockImplementation(async options => {
        const response = await fetchVtxos(options)
        if (!options?.scripts?.includes(script)) return response
        scans++
        if (!omitSuccessor) return response
        return { ...response, vtxos: response.vtxos.filter(c => c.txid !== fundedOutpoint.txid || c.vout !== fundedOutpoint.vout) }
      })
      try {
        const receipt = result.receipts![0]
        expect(await recoverBeaconReceipt(reader, descriptor, receipt.orderTxid)).toBeUndefined()
        expect(scans).toBe(1)
        omitSuccessor = false
        scans = 0
        expect(await recoverBeaconReceipt(reader, descriptor, receipt.orderTxid)).toEqual(receipt)
        expect(scans).toBe(1)
      } finally { spy.mockRestore() }
    }
    const current = await head({ txid: result.txid!, vout: 0 })
    await expect(offline(ids[0])).resolves.toEqual({ status: 'settled', receipt: result.receipts!.find(r => r.orderTxid === ids[0]), receiptVault: descriptor })
    expect(current.state.navSats).toBe(108500n - result.receipts!.reduce((n, r) => n + BigInt(r.payoutSats), 0n))
    expect(current.state.supply).toBe(idle.state.supply)
    const unfilled = await stageBeaconOrder(a, clients[1], descriptor, 1000, 'heads', async () => {}, 4)
    expect((await refundExpiredBeaconOrder(keeper, descriptor, unfilled)).action).toBe('waiting')
    await sleep(5000)
    expect((await executeBeaconStep(keeper, recovery)).action).toBe('refunded')
    expect(await receiptFor(keeper, unfilled)).toBe('refunded')
    await expect(offline(unfilled)).resolves.toEqual({ status: 'refunded' })
    expect(store.prepare('SELECT * FROM beacon_receipts').all()).toEqual([])
    expect((await head(current.coin)).coin.txid).toBe(current.coin.txid)
  } finally {
    store.close()
    for (const client of clients) client.dispose()
    for (const wallet of wallets) await wallet.dispose()
  }
})

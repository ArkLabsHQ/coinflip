import { createHash } from 'node:crypto'
import { ArkError, arkade, asset, Extension, isVtxoSpent, SingleKey, Transaction, UnknownPacket, type VirtualCoin, type Wallet } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import Database from 'better-sqlite3'
import { BEACON_SCHEMA, BeaconService, OperatorProofGate, SQLiteBeaconReceipts } from 'arkade-coinflip-server'
import { makePoolAdapter } from 'arkade-coinflip-server/dist/pool/adapter.js'
import { createQuicknetVerifier, type QuicknetProofRecord } from '@arkade-os/spellbook/quicknet'
import * as receiptModule from 'arkade-coinflip/dist/beacon-receipt.js'
import type { FlipReceipt } from 'arkade-coinflip/dist/beacon-receipt.js'
import {
  BeaconOrderRetries, beaconOrderContract, buildBeaconAdmission, createBeaconReceiptReader, discoverBeaconOrders, executeBeaconStep, fundedBeaconExposure, maxBeaconStake, quoteBeaconBet,
  readIndexedPendingTicket, recoverBeaconReceipt, recoverCheckedAdmission, recoverIndexedBeaconBatch, stageBeaconOrder, verifyFlipReceipt, verifyIndexedBeaconReceipt,
} from 'arkade-coinflip/dist/beacon-vault'
import { matchesPoolActivity, PoolHeadChanged, PoolReportMismatch, readPoolActivity } from 'arkade-coinflip/dist/pool-activity'
import { futureRound, timeOfRound } from 'arkade-coinflip/dist/beacon'
import {
  bootstrapPool, createPoolGameVault, createPoolSourceInspector, poolGameSnapshot, poolStatePackets, readPoolGamePosition, renewPool,
  type PoolBootstrapJournal, type PoolRenewalJournal,
} from 'arkade-coinflip/dist/pool-game-vault'
import { waitForIndexedResult, waitForVaultHead } from './test-helpers/await-beacon-index'
import { createTestWallet, fundWallet, regtest, sleep } from './helpers'

const initialNav = 600_000
const edgeBps = 100
const exposureBps = 2_000
const freshRound = () => futureRound(Math.floor(Date.now() / 1000), 6)

const plays = [
  { code: 0, stake: 1000, wins: 32, win: (roll: number) => roll % 2 === 0 },
  { code: 2, stake: 900, wins: 4, win: (roll: number) => roll % 21 === 0 },
  { code: 11, stake: 1100, wins: 8, win: (roll: number) => roll % 8 === 3 },
  { code: 101, stake: 1300, wins: 37, win: (roll: number) => roll < 37 },
  { code: 191, stake: 500, wins: 1, win: (roll: number) => roll === 63 },
  { code: 255, stake: 700, wins: 63, win: (roll: number) => roll < 63 },
]

function grossPayout(stake: number, wins: number) {
  return Math.floor((stake * 64 * (10_000 - edgeBps)) / (10_000 * wins))
}

it('settles six arcade games, isolates a stalled batch and recovers its original draw', async () => {
  const url = regtest.ark
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(url).hostname)
  const wallets: Wallet[] = []
  const clients: arkade.Arkade[] = []
  try {
    for (const sats of [700_000, 50_000, 50_000]) {
      const wallet = await createTestWallet(SingleKey.fromRandomBytes())
      wallets.push(wallet)
      expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
      await fundWallet(wallet, sats)
      clients.push(await arkade.Arkade.connect({ arkade: wallet.arkProvider, indexer: wallet.indexerProvider, network: wallet.network }))
    }

    const [founder, a, b] = wallets
    const [keeper, bettorA, bettorB] = clients
    const indexer = founder.indexerProvider
    const split = await createTestWallet(SingleKey.fromRandomBytes())
    wallets.push(split)
    const splitAddress = await split.getAddress()
    // Fund the independent founder with the other fixtures. No extra boarding round
    // or funding delay is needed while the first vault is intentionally jammed.
    const spareFounder = await createTestWallet(SingleKey.fromRandomBytes())
    wallets.push(spareFounder)
    const spareNav = 15_000
    await b.send({ recipients: [
      { address: splitAddress, amount: 700 }, { address: await spareFounder.getAddress(), amount: 20_000 },
    ] })
    // Use a different funded wallet for the second output. Spending b's
    // change immediately can race publication of the first transaction.
    await a.send({ recipients: [{ address: splitAddress, amount: 700 }] })
    let journal: PoolBootstrapJournal | undefined
    const { descriptor, snapshot } = await bootstrapPool(founder, {
      name: 'Quicknet arcade regtest', network: 'regtest', operatorUrl: url, initialNavSats: String(initialNav),
      operatorFeeBps: 0, minHouseEdgeBps: edgeBps, maxStakeBps: exposureBps,
      beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75, admissionProof: 1 },
    }, { load: async () => journal, save: async next => { journal = structuredClone(next) } })
    expect(descriptor.beacon?.games).toBe(2)
    const vault = createPoolGameVault(keeper, descriptor)
    const order = beaconOrderContract(keeper, descriptor)
    const head = (expected: { txid: string; vout: number }) =>
      waitForVaultHead(() => readPoolGamePosition(vault, descriptor, indexer), expected)
    const receiptFor = (client: arkade.Arkade, order: string) =>
      waitForIndexedResult(`receipt for ${order}`, () => recoverBeaconReceipt(client, descriptor, order))
    const idle = await head(snapshot.outpoint)
    expect(idle.state.navSats).toBe(BigInt(initialNav))
    expect(await recoverCheckedAdmission(bettorB, descriptor, poolGameSnapshot(idle), Date.now() - 60_000)).toBeUndefined()

    const cap = maxBeaconStake(initialNav, exposureBps, 191, edgeBps)
    const limit = initialNav * exposureBps / 10_000
    expect(cap).toBeGreaterThan(1800)
    expect(grossPayout(cap, 1) - cap).toBeLessThanOrEqual(limit)
    expect(grossPayout(cap + 1, 1) - cap - 1).toBeGreaterThan(limit)
    await expect(stageBeaconOrder(a, bettorA, descriptor, cap + 1, 191, async () => {})).rejects.toThrow()

    const readSplitCoins = () => split.getSpendableVtxos({ requireSynced: true, genericallySpendableOnly: true })
    const coinDeadline = Date.now() + 15_000
    let splitCoins = await readSplitCoins()
    while (splitCoins.length < 2 && Date.now() < coinDeadline) {
      await sleep(500)
      splitCoins = await readSplitCoins()
    }
    expect(splitCoins.map(coin => coin.value)).toEqual([700, 700])
    const saveDust = jest.fn()
    await expect(stageBeaconOrder(split, bettorA, descriptor, 1100, 0, saveDust, 120)).rejects.toThrow()
    expect(saveDust).not.toHaveBeenCalled()

    const ids: string[] = []
    for (let i = 0; i < plays.length; i += 2) {
      const left = plays[i], right = plays[i + 1]
      ids.push(...await Promise.all([
        stageBeaconOrder(i === 0 ? split : a, bettorA, descriptor, left.stake, left.code, async () => {}, 120),
        stageBeaconOrder(b, bettorB, descriptor, right.stake, right.code, async () => {}, 120),
      ]))
    }
    const spent = (await indexer.getVtxos({ outpoints: splitCoins.map(({ txid, vout }) => ({ txid, vout })), spendableOnly: false })).vtxos
    expect(spent).toHaveLength(2)
    for (const coin of spent) {
      expect(isVtxoSpent(coin)).toBe(true)
      expect(coin.arkTxId).toBe(ids[0])
    }
    const changeOutpoint = { txid: ids[0], vout: 1 }
    const { vtxos: change } = await indexer.getVtxos({ outpoints: [changeOutpoint], spendableOnly: false })
    expect(change).toEqual([expect.objectContaining({ ...changeOutpoint, value: 400, script: splitCoins[0].script })])
    const expensive = await stageBeaconOrder(a, bettorA, descriptor, 1800, 191, async () => {}, 35)
    const orders = await discoverBeaconOrders(keeper, descriptor)
    const selected = ids.map(id => orders.find(candidate => candidate.coin.txid === id)!)
    expect(selected.map(candidate => candidate.ticket[36])).toEqual(plays.map(play => play.code))
    const extra = orders.find(candidate => candidate.coin.txid === expensive)!
    expect(extra.ticket[36]).toBe(191)
    const aboveLimit = selected.map(candidate => candidate.coin.txid === ids[4] ? extra : candidate)
    await expect(async () => buildBeaconAdmission(keeper, descriptor, idle, aboveLimit, freshRound()).send()).rejects.toThrow(/exposure|liability|risk|budget/i)

    const riskRound = freshRound()
    const overBudget = vault.functions.admit({ arkadeScript: [riskRound] }).from(idle.coin)
    for (const candidate of aboveLimit) overBudget.from(candidate.coin, order.unlock.fill())
    const value = idle.coin.value + aboveLimit.reduce((sum, candidate) => sum + candidate.coin.value, 0)
    const roundPacket = Buffer.alloc(4)
    roundPacket.writeUInt32LE(riskRound)
    const control = asset.AssetGroup.create(asset.AssetId.fromString(descriptor.controlAssetId), null,
      [asset.AssetInput.create(0, 1n)], [asset.AssetOutput.create(0, 1n)], [])
    overBudget.to(vault.pkScript, BigInt(value))
      .withPacket(new UnknownPacket(36, Buffer.concat(aboveLimit.map(candidate => candidate.ticket))))
      .withPacket(new UnknownPacket(37, roundPacket))
      .withPacket(asset.Packet.create([control]))
    for (const packet of poolStatePackets({ ...idle.state, phase: 'funded' })) overBudget.withPacket(packet)
    await expect(overBudget.send()).rejects.toThrow(/failed to execute arkade script:.*opcode=OP_VERIFY/i)
    expect((await head(idle.coin)).coin.txid).toBe(idle.coin.txid)

    const acceptedRound = freshRound()
    const accepted = await buildBeaconAdmission(keeper, descriptor, idle, selected, acceptedRound).send()
    const funded = await head({ txid: accepted.txid, vout: 0 })
    const stakes = plays.reduce((sum, play) => sum + play.stake, 0)
    expect(funded.coin.txid).toBe(accepted.txid)
    expect(poolGameSnapshot(idle).admittedAt).toBeUndefined()
    expect(poolGameSnapshot(funded).admittedAt).toBeGreaterThan(0)
    expect(funded.coin.value).toBe(idle.coin.value + stakes)
    const pendingSnapshot = poolGameSnapshot(funded)
    if (!pendingSnapshot.admittedAt) throw new Error('Missing indexed admission time')
    const admittedAtMs = pendingSnapshot.admittedAt * 1000
    expect(await recoverCheckedAdmission(bettorB, descriptor, pendingSnapshot, admittedAtMs - 1)).toBeUndefined()
    const pendingHistory = await readPoolActivity(keeper, descriptor, pendingSnapshot, { requireCurrent: true })
    expect(pendingHistory.lockedStakeSats).toBe(String(stakes))
    expect(matchesPoolActivity(pendingHistory, JSON.parse(JSON.stringify(pendingHistory)))).toBe(true)
    expect(matchesPoolActivity(pendingHistory, { ...pendingHistory, feesSats: '1' })).toBe(false)
    expect(matchesPoolActivity(pendingHistory, { ...pendingHistory, events: pendingHistory.events.slice().reverse() })).toBe(false)
    await expect(readPoolActivity(keeper, descriptor, {
      ...pendingSnapshot, batch: { ...pendingSnapshot.batch!, ticketsHex: '00'.repeat(58 * 6) },
    }, { requireCurrent: true })).rejects.toBeInstanceOf(PoolReportMismatch)
    expect(pendingSnapshot.expiresAt).toEqual(expect.any(Number))
    for (const patch of [
      { expiresAt: pendingSnapshot.expiresAt! + 1 }, { expiresAtHeight: 888 },
      { recoveryMarginSeconds: pendingSnapshot.recoveryMarginSeconds + 1 },
      { requiredLifetimeSeconds: pendingSnapshot.requiredLifetimeSeconds - 1 },
    ]) {
      await expect(readPoolActivity(keeper, descriptor, { ...pendingSnapshot, ...patch }, { requireCurrent: true }))
        .rejects.toBeInstanceOf(PoolReportMismatch)
    }
    await expect(readPoolActivity(keeper, descriptor, poolGameSnapshot(idle), { requireCurrent: true })).rejects.toBeInstanceOf(PoolHeadChanged)
    const pendingBatch = fundedBeaconExposure(descriptor, poolGameSnapshot(funded))
    const maxPayoutSats = plays.reduce((sum, play) => sum + grossPayout(play.stake, play.wins), 0)
    expect(pendingBatch).toEqual({
      count: 6, stakeSats: stakes, maxPayoutSats, maxLossSats: maxPayoutSats - stakes, limitSats: limit,
      exposureSats: plays.reduce((sum, play) => sum + Math.max(play.stake, grossPayout(play.stake, play.wins) - play.stake), 0),
      games: { coin: 1, slots: 1, wheel: 1, dice: 1, lottery: 1, rocket: 1 },
    })
    expect(funded.state.navSats).toBe(idle.state.navSats)
    expect(funded.state.batch).toEqual({ round: acceptedRound, ticketsHex: Buffer.concat(selected.map(candidate => candidate.ticket)).toString('hex') })
    const fundedTx = Transaction.fromRaw(funded.sourceTx)
    const fundedCoin = { txid: funded.coin.txid, vout: funded.coin.vout, value: funded.coin.value }
    const inspectPoolSource = createPoolSourceInspector(vault, descriptor)
    expect(inspectPoolSource(fundedTx, fundedCoin).state).toEqual(funded.state)
    const differentTxid = (fundedCoin.txid.startsWith('0') ? '1' : '0') + fundedCoin.txid.slice(1)
    for (const mismatch of [{ txid: differentTxid }, { value: fundedCoin.value + 1 }, { vout: fundedCoin.vout + 1 }]) {
      expect(() => inspectPoolSource(fundedTx, { ...fundedCoin, ...mismatch })).toThrow()
    }
    expect(() => createPoolSourceInspector(vault, { ...descriptor, minHouseEdgeBps: edgeBps + 1 })(fundedTx, fundedCoin)).toThrow()
    for (const [client, slot] of [[bettorA, 0], [bettorB, plays.length - 1]] as const) {
      const orderTxid = ids[slot], { code, stake: stakeSats } = plays[slot]
      const calls = await waitForIndexedResult(`admission progress for ${orderTxid}`, async () => {
        const progress = jest.fn()
        expect(await recoverBeaconReceipt(client, descriptor, orderTxid, progress)).toBeUndefined()
        return progress.mock.calls.length ? progress.mock.calls : undefined
      })
      expect(calls).toHaveLength(1)
      expect(calls[0][0]).toMatchObject({
        phase: 'admitted', round: acceptedRound, headTxid: accepted.txid, ticketHex: hex.encode(selected[slot].ticket),
        admission: { orderTxid, round: acceptedRound, stakeSats, code, slot },
      })
      expect(calls[0][0]).not.toHaveProperty('receipt')
      expect(calls[0][0].admission).not.toHaveProperty('payoutSats')
    }
    let activeHead = accepted.txid
    if (process.env.BEACON_TEST_RENEWAL === '1') {
      // Keep the settlement transport open without sending it. The separate renewal scan
      // must still replace the funded output and leave every ticket on its original draw.
      await sleep(Math.max(0, timeOfRound(acceptedRound) * 1000 - Date.now() + 1200))
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      const submit = jest.spyOn(founder.arkProvider, 'submitTx').mockImplementation(async () => {
        await held
        throw new Error('Test settlement transport closed')
      })
      let renewal: PoolRenewalJournal | undefined
      let renewed: Awaited<ReturnType<typeof renewPool>> | undefined
      let error: unknown
      const stalled = new BeaconService(founder, {
        bootstrap: async () => ({ status: 'ready', descriptor_json: JSON.stringify(descriptor), request_json: '{}', journal_json: null, error: null }),
        activeRenewal: async () => undefined,
      }, makePoolAdapter(founder), {
        receipt: async () => undefined, recent: async () => [], save: async () => {},
      }, async () => {
        if (!submit.mock.calls.length || renewal || error) return
        try {
          renewed = await renewPool(b, descriptor, {
            load: async () => renewal, save: async next => { renewal = structuredClone(next) },
          }, { signal: AbortSignal.timeout(35_000) })
        } catch (reason) { error = reason }
        finally { stalled.stop() }
      })
      try {
        stalled.start()
        const deadline = Date.now() + 50_000
        while (!renewed && !error && Date.now() < deadline) await sleep(100)
        if (error) throw error
        expect(submit).toHaveBeenCalledTimes(1)
        if (!renewed) throw new Error('The pending settlement prevented vault maintenance')
      } finally {
        stalled.stop()
        submit.mockRestore()
        release()
      }
      expect(renewed.snapshot.batch).toEqual(funded.state.batch)
      expect(fundedBeaconExposure(descriptor, renewed.snapshot)).toEqual(pendingBatch)
      expect(renewed.snapshot.admittedAt).toBeUndefined()
      expect(renewed.nextHead.txid).not.toBe(funded.coin.txid)
      activeHead = renewed.nextHead.txid
      const preserved = await readIndexedPendingTicket(bettorB, descriptor, renewed.snapshot, ids[0])
      expect(preserved).toMatchObject({
        orderTxid: ids[0], admissionTxid: accepted.txid, headTxid: activeHead,
        round: acceptedRound, slot: 0, admittedAt: pendingSnapshot.admittedAt, settlementTxid: null,
      })
    }

    const drawAtMs = timeOfRound(acceptedRound) * 1000
    const nearDraw = process.env.BEACON_TEST_RENEWAL !== '1' && Date.now() + 1000 < drawAtMs
    if (nearDraw) expect(await executeBeaconStep(keeper, descriptor)).toMatchObject({ action: 'waiting', drawAtMs })
    await sleep(Math.max(0, drawAtMs - Date.now() + (nearDraw ? 100 : 1400)))
    const unpublished = new Set<string>()
    const settled = await executeBeaconStep(keeper, descriptor, nearDraw ? {
      fetch: async (url, init) => {
        if (unpublished.has(String(url))) return fetch(url, init)
        unpublished.add(String(url))
        return new Response(null, { status: 404 })
      },
    } : undefined)
    if (nearDraw) expect(unpublished.size).toBeGreaterThan(0)
    expect(settled.action).toBe('settled')
    expect(settled.receipts).toHaveLength(6)
    const payoutTx = await waitForIndexedResult(`settlement transaction ${settled.txid}`, async () => {
      const { txs } = await indexer.getVirtualTxs([settled.txid!])
      return txs.map(value => Transaction.fromPSBT(base64.decode(value))).find(value => value.id === settled.txid)
    })
    let output = 1, total = 0
    for (const [slot, play] of plays.entries()) {
      const receipt = settled.receipts![slot]
      const ticket = Buffer.from(selected[slot].ticket)
      const roll = createHash('sha256').update('coinflip/quicknet/v1').update(Buffer.from(receipt.signature, 'hex'))
        .update(ticket).update(Buffer.of(slot)).digest()[0] % 64
      const gross = grossPayout(play.stake, play.wins)
      const payout = play.win(roll) ? gross : 0
      expect(quoteBeaconBet(play.stake, play.code, edgeBps)).toMatchObject({
        wins: play.wins, payoutSats: gross, exposureSats: Math.max(play.stake, gross - play.stake),
      })
      expect(receipt).toMatchObject({
        orderTxid: ids[slot], txid: settled.txid, ticketHex: ticket.toString('hex'), slot, round: acceptedRound,
        code: play.code, roll, stakeSats: play.stake, payoutSats: payout,
      })
      expect(verifyFlipReceipt(receipt)).toBe(true)
      expect(verifyFlipReceipt({ ...receipt, roll: (roll + 1) % 64 })).toBe(false)
      expect(verifyFlipReceipt({ ...receipt, code: play.code === 1 ? 0 : 1 })).toBe(false)
      expect(verifyFlipReceipt({ ...receipt, payoutSats: payout + 1 })).toBe(false)
      expect(await receiptFor(bettorA, ids[slot])).toEqual(receipt)
      if (payout) {
        const txout = payoutTx.getOutput(output++)
        expect(txout.amount).toBe(BigInt(payout))
        expect(hex.encode(txout.script!)).toBe('5120' + ticket.subarray(0, 32).toString('hex'))
        total += payout
      }
    }
    const read = createBeaconReceiptReader(bettorA)
    const getTxs = a.indexerProvider.getVirtualTxs.bind(a.indexerProvider)
    const txPages = jest.spyOn(a.indexerProvider, 'getVirtualTxs')
    const getCoins = a.indexerProvider.getVtxos.bind(a.indexerProvider)
    const coinPages = jest.spyOn(a.indexerProvider, 'getVtxos')
    try {
      const standard = process.env.BEACON_TEST_RENEWAL !== '1'
      if (standard) coinPages.mockImplementation(async options => {
        const page = getCoins(options)
        await Promise.resolve()
        expect(txPages).toHaveBeenCalledTimes(coinPages.mock.calls.length - 1)
        return page
      })
      const observed = ids.map(() => jest.fn())
      expect(await Promise.all(ids.map((id, slot) => read(descriptor, id, undefined, observed[slot])))).toEqual(settled.receipts)
      for (const [slot, observer] of observed.entries()) {
        expect(observer).toHaveBeenCalledTimes(1)
        expect(observer.mock.calls[0][0]).toMatchObject({
          orderTxid: ids[slot], slot, round: acceptedRound, admissionTxid: accepted.txid, headTxid: activeHead,
          settlementTxid: settled.txid, orderedAt: expect.any(Number), admittedAt: poolGameSnapshot(funded).admittedAt,
          drawAt: timeOfRound(acceptedRound), settledAt: expect.any(Number),
        })
        observer.mockClear()
      }
      if (standard) {
        expect(coinPages).toHaveBeenCalledTimes(3)
        expect(txPages).toHaveBeenCalledTimes(2)
        expect(txPages.mock.calls[1][0]).toHaveLength(1 + plays.length)
        expect(txPages.mock.calls[1][0]).toContain(settled.txid)
        const [orders, admissions, settlements] = await Promise.all(coinPages.mock.results.map(row => row.value))
        const [sources, proofs] = await Promise.all(txPages.mock.results.map(row => row.value))
        coinPages.mockImplementation(getCoins)
        for (const missing of ['output', 'signature', 'checkpoint']) {
          const txs = (proofs.txs as string[]).filter(encoded => {
            const id = Transaction.fromPSBT(base64.decode(encoded)).id
            return missing === 'output' || (missing === 'signature' ? id !== settled.txid : id === settled.txid)
          })
          coinPages.mockResolvedValueOnce(orders).mockResolvedValueOnce(admissions)
            .mockResolvedValueOnce(missing === 'output' ? { vtxos: [] } : settlements)
          txPages.mockResolvedValueOnce(sources).mockResolvedValueOnce({ txs })
          expect(await Promise.all(ids.map((id, slot) => read(descriptor, id, undefined, observed[slot])))).toEqual(ids.map(() => undefined))
          for (const observer of observed) expect(observer).not.toHaveBeenCalled()
        }
        expect(await Promise.all(ids.map(id => read(descriptor, id)))).toEqual(settled.receipts)

        const orderId = ids[0]
        const orderCoin = orders.vtxos.find((coin: VirtualCoin) => coin.txid === orderId)
        const checkpointId = orderCoin?.spentBy
        expect(checkpointId).toMatch(/^[a-f0-9]{64}$/)
        // The spend is visible before the successor VTXO. Even a complete
        // signed admission is progress only. Never return a receipt here.
        for (const mode of ['signed', 'missing signature', 'wrong input']) {
          const pending = createBeaconReceiptReader(bettorA, undefined, { watch: true })
          const report = jest.fn(), record = jest.fn()
          coinPages.mockResolvedValueOnce({ vtxos: [orderCoin] }).mockResolvedValueOnce({ vtxos: [] })
          if (mode === 'wrong input') coinPages.mockResolvedValueOnce({ vtxos: [orderCoin] })
          if (mode === 'missing signature') txPages.mockImplementationOnce(async ids => {
            const result = await getTxs(ids)
            return { ...result, txs: result.txs.map(encoded => {
              const tx = Transaction.fromPSBT(base64.decode(encoded))
              if (tx.id !== accepted.txid) return encoded
              return base64.encode(Transaction.fromRaw(tx.toBytes()).toPSBT())
            }) }
          })
          expect(await pending(descriptor, orderId, report, record)).toBeUndefined()
          expect(record).not.toHaveBeenCalled()
          if (mode === 'signed') expect(report).toHaveBeenCalledWith(expect.objectContaining({
            phase: 'accepted', admission: expect.objectContaining({ orderTxid: orderId, slot: 0, round: acceptedRound }),
          }))
          else expect(report).not.toHaveBeenCalled()
        }

        const watch = createBeaconReceiptReader(bettorA, undefined, { watch: true })
        let settlementAvailable = false
        txPages.mockClear().mockImplementation(async ids => {
          const result = await getTxs(ids)
          return settlementAvailable ? result : {
            ...result, txs: result.txs.filter(encoded => Transaction.fromPSBT(base64.decode(encoded)).id !== settled.txid),
          }
        })
        coinPages.mockClear()
        coinPages.mockResolvedValueOnce({ vtxos: [orderCoin] }).mockResolvedValueOnce(admissions).mockResolvedValueOnce({ vtxos: [] })
        const progress = jest.fn()
        expect(await watch(descriptor, orderId, progress)).toBeUndefined()
        expect(txPages.mock.calls[0][0]).toEqual(expect.arrayContaining([orderId, accepted.txid, checkpointId]))
        expect(txPages.mock.calls.flatMap(([ids]) => ids).filter(id => id === checkpointId)).toHaveLength(1)
        expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({
          phase: 'verifying', admission: expect.objectContaining({ orderTxid: orderId, slot: 0, round: acceptedRound }),
        }))

        txPages.mockClear()
        coinPages.mockClear()
        settlementAvailable = true
        expect(await watch(descriptor, orderId)).toEqual(settled.receipts![0])
        expect(txPages).toHaveBeenCalledTimes(1)
        expect(txPages).toHaveBeenCalledWith([settled.txid])
        expect(coinPages).toHaveBeenCalledTimes(3)
      }
    } finally {
      txPages.mockRestore()
      coinPages.mockRestore()
    }
    const claimed = settled.receipts![0]
    expect(await verifyIndexedBeaconReceipt(bettorB, descriptor, claimed)).toMatchObject({
      orderTxid: ids[0], admissionTxid: accepted.txid, headTxid: activeHead, settlementTxid: settled.txid,
      orderedAt: expect.any(Number), admittedAt: expect.any(Number), settledAt: expect.any(Number),
    })
    expect(await verifyIndexedBeaconReceipt(bettorB, descriptor, { ...claimed, txid: accepted.txid! })).toBe('mismatch')
    expect(await verifyIndexedBeaconReceipt(bettorB, descriptor, { ...claimed, payoutSats: claimed.payoutSats + 1 })).toBe('mismatch')
    const oneWallet = createBeaconReceiptReader(bettorA, new Set([splitCoins[0].script]))
    expect(await oneWallet(descriptor, ids[0])).toEqual(settled.receipts![0])
    await expect(oneWallet(descriptor, ids[1])).rejects.toThrow('different wallet')
    const current = await head({ txid: settled.txid!, vout: 0 })
    expect(payoutTx.outputsLength).toBe(output + 2)
    expect(current.state.navSats).toBe(BigInt(initialNav + stakes - total))
    expect(current.state.supply).toBe(idle.state.supply)
    expect(current.state.phase).toBe('idle')
    const settledSnapshot = poolGameSnapshot(current)
    expect(await recoverCheckedAdmission(bettorB, descriptor, settledSnapshot, admittedAtMs - 1)).toEqual(settled.receipts)
    expect(await recoverCheckedAdmission(bettorB, descriptor, settledSnapshot, admittedAtMs)).toBeUndefined()
    expect(await recoverCheckedAdmission(bettorB, descriptor, settledSnapshot, admittedAtMs + 1)).toBeUndefined()
    expect(await recoverIndexedBeaconBatch(bettorB, descriptor, settledSnapshot, { txid: accepted.txid, round: acceptedRound }))
      .toEqual(settled.receipts)
    if (activeHead !== accepted.txid) {
      expect(await recoverIndexedBeaconBatch(bettorB, descriptor, settledSnapshot, { txid: activeHead, round: acceptedRound }))
        .toEqual(settled.receipts)
    }

    await sleep(Math.max(0, extra.expires * 1000 - Date.now() + 1000))
    const queuedStake = 800
    const queued = await stageBeaconOrder(b, bettorB, descriptor, queuedStake, 'tails', async () => {}, 120)
    const queuedOrders = await discoverBeaconOrders(keeper, descriptor)
    expect(queuedOrders.map(candidate => candidate.coin.txid)).toEqual([expensive, queued])
    const queuedTicket = hex.encode(queuedOrders[1].ticket)
    const admission = await executeBeaconStep(keeper, descriptor)
    expect(admission.action).toBe('admitted')
    const queuedHead = await head({ txid: admission.txid!, vout: 0 })
    expect(queuedHead.coin.txid).toBe(admission.txid)
    expect(queuedHead.state.phase).toBe('funded')
    expect(queuedHead.state.batch?.ticketsHex).toBe(queuedTicket)
    expect(queuedHead.coin.value).toBe(current.coin.value + queuedStake)
    expect(await recoverBeaconReceipt(bettorB, descriptor, expensive)).toBeUndefined()
    await expect(recoverCheckedAdmission(bettorB, descriptor, settledSnapshot, admittedAtMs - 1))
      .rejects.toBeInstanceOf(PoolHeadChanged)

    const queuedRound = queuedHead.state.batch!.round
    const newer = poolGameSnapshot(queuedHead)
    expect(queuedRound).toBeGreaterThan(acceptedRound)
    const verifiedRun = jest.fn()
    expect(await recoverIndexedBeaconBatch(bettorB, descriptor, newer, { txid: accepted.txid, round: acceptedRound }, verifiedRun))
      .toEqual(settled.receipts)
    expect(verifiedRun).toHaveBeenCalledTimes(1)
    expect(verifiedRun.mock.calls[0][0]).toEqual([...new Set([accepted.txid, activeHead])])
    expect(await recoverIndexedBeaconBatch(bettorB, descriptor, newer, { txid: activeHead, round: acceptedRound }))
      .toEqual(settled.receipts)
    expect(await recoverIndexedBeaconBatch(bettorB, descriptor, newer, { txid: accepted.txid, round: queuedRound }, verifiedRun)).toBeUndefined()
    expect(verifiedRun).toHaveBeenCalledTimes(1)
    expect(await recoverCheckedAdmission(bettorB, descriptor, newer, admittedAtMs - 1)).toBeUndefined()
    // Let this exact draw go overdue. Admission must stop before any more wallet inputs are staged.
    await sleep(Math.max(0, timeOfRound(queuedRound) * 1000 - Date.now() + 12_100))
    const saveBlocked = jest.fn()
    await expect(stageBeaconOrder(a, bettorA, descriptor, 500, 'heads', saveBlocked)).rejects.toThrow('Settlement is delayed')
    expect(saveBlocked).not.toHaveBeenCalled()

    // A signer unable to verify the draw can still release the separate, unadmitted order.
    const onSettlement = jest.fn()
    const missing = { expectedRound: queuedRound, onSettlement, fetch: async () => new Response(null, { status: 503 }) }
    await expect(executeBeaconStep(keeper, descriptor, missing)).rejects.toThrow('No verified Quicknet proof')
    const attempted = { txid: queuedHead.coin.txid, vout: queuedHead.coin.vout, round: queuedRound }
    expect(onSettlement).toHaveBeenLastCalledWith({ ...attempted, issue: 'proof-unavailable', outcome: 'proof-unavailable' })
    // The operator reports a byte offset. Recover it from this vault's earlier indexed settlement.
    const script = Extension.fromTx(payoutTx).getEmulatorPacket()!.entries.find(entry => entry.vin === 0)!.script
    const ops = arkade.ArkadeScript.decode(script)
    expect(ops.filter(op => op === 'CHECKSIGFROMSTACK')).toHaveLength(1)
    const position = arkade.ArkadeScript.encode(ops.slice(0, ops.indexOf('CHECKSIGFROMSTACK'))).length
    expect(script[position]).toBe(arkade.ARKADE_OP.CHECKSIGFROMSTACK)
    const failure = (offset: number) => `script=1 opcode=OP_CHECKSIGFROMSTACK position=${offset}: unsupported pubkey scheme`
    const prefix = 'INVALID_ARK_PSBT (1): input 0: failed to execute arkade script: '
    const rejection = prefix + failure(position)
    const unrelated = jest.spyOn(founder.arkProvider, 'submitTx')
    try {
      for (const kind of ['transaction', 'context', 'position', 'ambiguous', 'malformed'] as const) {
        unrelated.mockImplementationOnce(async tx => {
          const stale = Transaction.fromPSBT(base64.decode(tx))
          if (kind === 'transaction') stale.updateOutput(0, { amount: stale.getOutput(0).amount! - 1n }, true)
          if (kind === 'context') {
            const witness = stale.getInput(0).witnessUtxo!
            stale.updateInput(0, { witnessUtxo: { ...witness, amount: witness.amount + 1n } }, true)
          }
          const reason = kind === 'position' ? prefix + failure(position - 1)
            : kind === 'ambiguous' ? rejection + ' ' + failure(position - 1) : rejection
          throw new ArkError(1, reason, 'INVALID_ARK_PSBT', { tx: kind === 'malformed' ? 'bad' : base64.encode(stale.toPSBT()) })
        })
        await expect(executeBeaconStep(keeper, descriptor, { expectedRound: queuedRound, onSettlement }))
          .rejects.toThrow('unsupported pubkey scheme')
        expect(onSettlement).toHaveBeenLastCalledWith(expect.objectContaining({ ...attempted, outcome: 'submission-failed' }))
        expect(onSettlement.mock.calls.at(-1)![0].issue).toBeUndefined()
      }
    } finally { unrelated.mockRestore() }
    const ending = new BeaconOrderRetries()
    const lateProof = jest.spyOn(founder.arkProvider, 'submitTx').mockImplementationOnce(async tx => {
      void ending.spends.drain()
      throw new ArkError(1, rejection, 'INVALID_ARK_PSBT', { tx })
    })
    try {
      await expect(executeBeaconStep(keeper, descriptor, { onSettlement, retries: ending })).rejects.toThrow('unsupported pubkey scheme')
      await ending.spends.drain()
      expect(lateProof).toHaveBeenCalledTimes(1)
      expect(onSettlement).toHaveBeenLastCalledWith(expect.objectContaining({ ...attempted, outcome: 'unsupported-proof' }))
    } finally { lateProof.mockRestore() }
    let rejectedId: string | undefined, operatorAt = 0
    const rejectSettlement = jest.spyOn(founder.arkProvider, 'submitTx').mockImplementationOnce(async tx => {
      operatorAt = Date.now()
      rejectedId = Transaction.fromPSBT(base64.decode(tx)).id
      throw new ArkError(1, rejection, 'INVALID_ARK_PSBT', { tx })
    })
    let stored: string | undefined
    const proofStore = {
      save: async (proof: QuicknetProofRecord) => { stored = JSON.stringify(proof) },
      load: jest.fn(async (_round: number) => stored && JSON.parse(stored)),
    }
    const onDrawProof = jest.fn()
    const refunded = await executeBeaconStep(keeper, descriptor, { onSettlement, onDrawProof, proofStore }).finally(() => rejectSettlement.mockRestore())
    expect(JSON.parse(stored!)).toMatchObject({ version: 1, round: queuedRound })
    expect(onDrawProof).toHaveBeenCalledWith({ ...attempted, signature: JSON.parse(stored!).signature })
    expect(rejectedId).toMatch(/^[a-f0-9]{64}$/)
    expect(onSettlement).toHaveBeenLastCalledWith({
      ...attempted, issue: 'unsupported-proof', outcome: 'unsupported-proof',
      rejectedSettlement: {
        candidateTxid: rejectedId, operatorEvidence: 'matched', emulationContext: 'matched',
        failedCheck: { input: 0, script: 1, position, opcode: 'OP_CHECKSIGFROMSTACK' },
        attemptWindow: { startMs: expect.any(Number), endMs: expect.any(Number) },
      },
    })
    const window = onSettlement.mock.calls.at(-1)![0].rejectedSettlement.attemptWindow
    expect(window.startMs).toBeLessThanOrEqual(operatorAt)
    expect(window.endMs).toBeGreaterThanOrEqual(operatorAt)
    expect(refunded.action).toBe('refunded')
    expect((await head(queuedHead.coin)).state).toEqual(queuedHead.state)

    let spareJournal: PoolBootstrapJournal | undefined
    // Check the actual SDK -> provider payload, independently of another builder.build().
    // No bytes from the checkpoint or operator error should reach the public state.
    const traceDb = new Database(':memory:').exec(BEACON_SCHEMA)
    const traceStore = new SQLiteBeaconReceipts({
      run: async (sql: string, values: unknown[] = []) => { traceDb.prepare(sql).run(...values) },
      get: async <T>(sql: string, values: unknown[] = []) => traceDb.prepare(sql).get(...values) as T | undefined,
      all: async <T>(sql: string, values: unknown[] = []) => traceDb.prepare(sql).all(...values) as T[],
    })
    await traceStore.proofStore.save(JSON.parse(stored!))
    const restart = () => new BeaconService(founder, {
      bootstrap: async () => ({ status: 'ready', descriptor_json: JSON.stringify(descriptor), request_json: '{}', journal_json: null, error: null }),
      activeRenewal: async () => undefined,
    }, makePoolAdapter(founder), traceStore, async () => {})
    const traced = restart()
    const digest = (encoded: string) => createHash('sha256').update(base64.decode(encoded)).digest('hex')
    const rejected = jest.spyOn(founder.arkProvider, 'submitTx').mockImplementationOnce(async tx => {
      throw new ArkError(1, rejection, 'INVALID_ARK_PSBT', { tx })
    })
    try {
      await expect(traced.tick()).rejects.toThrow('unsupported pubkey scheme')
      expect(rejected).toHaveBeenCalledTimes(1)
      const [sent, checkpoints] = rejected.mock.calls[0]
      expect(checkpoints).toHaveLength(1)
      const state = await traced.state(true)
      expect(state.rejectedSettlement?.submission).toEqual({
        arkPsbtSha256: digest(sent), checkpointPsbtSha256: digest(checkpoints[0]), operatorEcho: 'identical',
      })
      expect(JSON.stringify(state)).not.toContain(sent)
      expect(JSON.stringify(state)).not.toContain(checkpoints[0])
      expect(state.rejectedSettlement?.candidateTxid).toBe(rejectedId)
      expect(state.snapshot?.outpoint.txid).toBe(queuedHead.coin.txid)
      expect(state.rejectionHistory).toMatchObject({
        ...attempted, count: 1, payloadChanges: 0, echoDifferences: 0, latest: state.rejectedSettlement,
      })
      await traced.shutdown()
      const reopened = restart()
      try {
        const restored = await reopened.state(true)
        expect(restored.rejectionHistory).toEqual(state.rejectionHistory)
        expect(restored.rejectedSettlement).toBeUndefined()
        expect(restored.rejectedBatch).toEqual({ txid: attempted.txid, round: attempted.round })
        expect(rejected).toHaveBeenCalledTimes(1)
      } finally { await reopened.shutdown() }
    } finally {
      rejected.mockRestore()
      await traced.shutdown()
      traceDb.close()
    }

    const { descriptor: spare, snapshot: spareGenesis } = await bootstrapPool(spareFounder, {
      name: 'Independent arcade regtest vault', network: 'regtest', operatorUrl: url, initialNavSats: String(spareNav),
      operatorFeeBps: 0, minHouseEdgeBps: edgeBps, maxStakeBps: exposureBps,
      beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75 },
    }, { load: async () => spareJournal, save: async next => { spareJournal = structuredClone(next) } })
    expect(spare.operatorUrl).toBe(descriptor.operatorUrl)
    expect(spare.controlAssetId).not.toBe(descriptor.controlAssetId)
    expect(spare.shareAssetId).not.toBe(descriptor.shareAssetId)

    const proofs = new OperatorProofGate(['primary', 'spare'])
    proofs.restored('primary', operatorAt, descriptor.controlAssetId)
    proofs.restored('spare', 0)
    expect(proofs.status()).toMatchObject({ complete: true, rejectedBatches: 1 })
    const spareReceipts = new Map<string, FlipReceipt>()
    const spareService = new BeaconService(spareFounder, {
      bootstrap: async () => ({ status: 'ready', descriptor_json: JSON.stringify(spare), request_json: '{}', journal_json: null, error: null }),
      activeRenewal: async () => undefined,
    }, makePoolAdapter(spareFounder), {
      receipt: async id => spareReceipts.get(id),
      recent: async () => Array.from(spareReceipts.values()),
      save: async receipts => { for (const receipt of receipts) spareReceipts.set(receipt.orderTxid, receipt) },
    }, async () => {}, undefined, proofs)
    expect(await spareService.state()).toMatchObject({ status: 'ready', snapshot: { outpoint: spareGenesis.outpoint }, recent: [] })
    const spareStake = 600
    const spareOrder = await stageBeaconOrder(a, bettorA, spare, spareStake, 'heads', async () => {}, 120)
    await waitForIndexedResult('orders and admission in the independent vault', async () => (await spareService.tick()) || undefined)
    const spareAdmission = await waitForIndexedResult('funded independent vault', async () => {
      const state = await spareService.state(true)
      return state.snapshot?.batch ? state.snapshot : undefined
    })
    const spareRound = spareAdmission.batch!.round
    expect(spareRound).toBeGreaterThan(queuedRound)
    expect(spareAdmission.navSats).toBe(String(spareNav))
    await sleep(Math.max(0, timeOfRound(spareRound) * 1000 - Date.now() + 1400))
    let closing: Promise<void> | undefined
    const send = spareFounder.arkProvider.submitTx.bind(spareFounder.arkProvider)
    const submission = jest.spyOn(spareFounder.arkProvider, 'submitTx').mockImplementationOnce(async (...args) => {
      const accepted = await send(...args)
      closing = spareService.shutdown()
      return accepted
    })
    try {
      expect(await spareService.tick()).toBe(true)
      expect(closing).toBeDefined()
      await closing
      expect(spareReceipts.has(spareOrder)).toBe(true)
      expect(await spareService.tick()).toBe(false)
      expect(submission).toHaveBeenCalledTimes(1)
    } finally { submission.mockRestore() }
    const answer = await spareService.receipt(spareOrder)
    if (answer.status !== 'settled') throw new Error('Independent vault did not settle its wager')
    const spareReceipt = answer.receipt
    expect(spareReceipt).toMatchObject({ orderTxid: spareOrder, round: spareRound, stakeSats: spareStake })
    expect(verifyFlipReceipt(spareReceipt)).toBe(true)
    const verified = await waitForIndexedResult('independent wager proof', async () => {
      const evidence = await verifyIndexedBeaconReceipt(bettorA, spare, spareReceipt)
      return evidence === 'unavailable' ? undefined : evidence
    })
    expect(verified).toMatchObject({ admissionTxid: spareAdmission.outpoint.txid, settlementTxid: spareReceipt.txid, round: spareRound })
    const spareIdle = await waitForIndexedResult('settled independent vault', async () => {
      const { snapshot } = await spareService.state(true)
      return snapshot?.outpoint.txid === spareReceipt.txid ? snapshot : undefined
    })
    expect(proofs.status().rejectedBatches).toBe(1)
    if (!spareAdmission.admittedAt) throw new Error('Missing indexed independent admission time')
    expect(await recoverCheckedAdmission(bettorA, spare, spareIdle, spareAdmission.admittedAt * 1000 - 1)).toBeUndefined()
    await expect(spareService.receipt(queued)).rejects.toThrow('Not a vault order')
    expect((await head(queuedHead.coin)).state).toEqual(queuedHead.state)
    expect(await recoverIndexedBeaconBatch(bettorB, descriptor, poolGameSnapshot(queuedHead), attempted)).toBeUndefined()

    const txReads = jest.spyOn(b.indexerProvider, 'getVirtualTxs')
    const coinReads = jest.spyOn(b.indexerProvider, 'getVtxos')
    try {
      const progress = jest.fn(), observed = jest.fn()
      expect(await recoverBeaconReceipt(bettorB, descriptor, queued, progress, observed)).toBeUndefined()
      expect(observed).toHaveBeenCalledTimes(1)
      expect(observed.mock.calls[0][0]).toMatchObject({
        orderTxid: queued, slot: 0, admissionTxid: admission.txid, headTxid: admission.txid,
        round: queuedRound, orderedAt: expect.any(Number), admittedAt: poolGameSnapshot(queuedHead).admittedAt,
        drawAt: timeOfRound(queuedRound), settlementTxid: null, settledAt: null, orderToSettlementSec: null,
      })
      expect(observed.mock.calls[0][0]).not.toHaveProperty('payoutSats')
      expect(progress).toHaveBeenCalledTimes(1)
      expect(progress.mock.calls[0][0]).toMatchObject({
        phase: 'admitted', round: queuedRound, headTxid: admission.txid,
        admission: { orderTxid: queued, round: queuedRound, stakeSats: queuedStake, code: 1, slot: 0 },
      })
      const checkpointTxid = hex.encode(Transaction.fromRaw(queuedHead.sourceTx).getInput(1).txid!)
      expect(txReads).toHaveBeenCalledTimes(2)
      expect(txReads).toHaveBeenNthCalledWith(1, [admission.txid, queued])
      expect(txReads).toHaveBeenNthCalledWith(2, [checkpointTxid])
      expect(coinReads).toHaveBeenCalledTimes(2)

      const verifyPending = () => readIndexedPendingTicket(bettorB, descriptor, poolGameSnapshot(queuedHead), queued)
      txReads.mockClear()
      coinReads.mockClear()
      expect(await verifyPending()).toEqual(observed.mock.calls[0][0])
      const requestGroups = txReads.mock.calls.map(([ids]) => ids)
      expect(requestGroups[0]).toEqual(expect.arrayContaining([admission.txid, queued, descriptor.bootstrapTxid]))
      expect(requestGroups.flat().filter(id => id === admission.txid)).toHaveLength(1)
      expect(requestGroups.flat()).toContain(checkpointTxid)
      const pointReads = coinReads.mock.calls.flatMap(([query]) => query?.outpoints ?? [])
      expect(pointReads).toEqual([{ txid: queued, vout: 0 }, { txid: admission.txid, vout: 0 }])
      txReads.mockResolvedValueOnce({ txs: [] })
      await expect(verifyPending()).rejects.toThrow(/Missing transaction/)
      expect(await verifyPending()).toEqual(observed.mock.calls[0][0])
    } finally {
      txReads.mockRestore()
      coinReads.mockRestore()
    }
    const fetchWrongDraw = jest.fn()
    expect(await executeBeaconStep(keeper, descriptor, { expectedRound: queuedRound + 1, fetch: fetchWrongDraw }))
      .toEqual({ action: 'waiting' })
    expect(fetchWrongDraw).not.toHaveBeenCalled()
    // The operator rejected the first submission. A relay outage must not block this exact proof on retry.
    const unavailableRelay = jest.fn(async () => new Response(null, { status: 503 }))
    // A cold verifier cannot reuse the previous keeper's in-memory BLS checks.
    proofStore.load.mockClear()
    const cold = jest.spyOn(receiptModule, 'readArcadeRound').mockImplementationOnce(createQuicknetVerifier().readRound)
    const queuedSettlement = await executeBeaconStep(keeper, descriptor, {
      expectedRound: queuedRound, fetch: unavailableRelay, onSettlement, proofStore,
    }).finally(() => cold.mockRestore())
    expect(proofStore.load).toHaveBeenCalledWith(queuedRound)
    expect(unavailableRelay).not.toHaveBeenCalled()
    expect(onSettlement).toHaveBeenLastCalledWith({ ...attempted, outcome: 'submitted' })
    expect(queuedSettlement.action).toBe('settled')
    expect(queuedSettlement.receipts).toHaveLength(1)
    const queuedReceipt = queuedSettlement.receipts![0]
    expect(queuedReceipt).toMatchObject({ orderTxid: queued, round: queuedRound, ticketHex: queuedTicket, stakeSats: queuedStake })
    expect(verifyFlipReceipt(queuedReceipt)).toBe(true)
    expect(await receiptFor(bettorB, queued)).toEqual(queuedReceipt)
    expect(await executeBeaconStep(keeper, descriptor, { expectedRound: queuedRound })).toEqual({ action: 'waiting' })
    const settledHead = await head({ txid: queuedSettlement.txid!, vout: 0 })
    expect(settledHead.state.navSats).toBe(current.state.navSats + BigInt(queuedStake - queuedReceipt.payoutSats))
    const recoveredSnapshot = poolGameSnapshot(settledHead)
    const queuedAdmittedAt = poolGameSnapshot(queuedHead).admittedAt
    if (!queuedAdmittedAt) throw new Error('Missing indexed queued admission time')
    expect(await recoverCheckedAdmission(bettorB, descriptor, recoveredSnapshot, queuedAdmittedAt * 1000 - 1)).toEqual([queuedReceipt])
    expect(await recoverIndexedBeaconBatch(bettorB, descriptor, recoveredSnapshot, attempted))
      .toEqual([queuedReceipt])
    expect(await recoverIndexedBeaconBatch(bettorB, descriptor, recoveredSnapshot, { ...attempted, round: queuedRound + 1 }))
      .toBeUndefined()
    expect(await recoverIndexedBeaconBatch(bettorB, descriptor, recoveredSnapshot, {
      txid: spareAdmission.outpoint.txid, round: spareRound,
    })).toBeUndefined()
    await expect(readIndexedPendingTicket(bettorB, descriptor, poolGameSnapshot(queuedHead), queued))
      .rejects.toBeInstanceOf(PoolHeadChanged)

    const cache = new Map<string, FlipReceipt>()
    let held = true
    const rejectedAt = queuedAdmittedAt * 1000 - 1
    const replay = (batch: boolean) => new BeaconService(founder, {
      bootstrap: async () => ({ status: 'ready', descriptor_json: JSON.stringify(descriptor), request_json: '{}', journal_json: null, error: null }),
      activeRenewal: async () => undefined,
    }, makePoolAdapter(founder), {
      receipt: async id => cache.get(id), recent: async () => [...cache.values()],
      save: async records => { for (const record of records) cache.set(record.orderTxid, record) },
      admissionHold: async () => ({
        held, failed: batch ? attempted : undefined, rejectedAt: batch ? undefined : rejectedAt,
        recovery: undefined, observedAt: rejectedAt,
      }),
      clearReplayedAdmission: async (asset, cutoff) => {
        expect(asset).toBe(descriptor.controlAssetId)
        expect(cutoff).toBe(rejectedAt)
        held = false
        return true
      },
      clearReplayedBatch: async (asset, batch, recoveryOnly) => {
        expect(asset).toBe(descriptor.controlAssetId)
        expect(batch).toEqual(attempted)
        held = recoveryOnly
        return true
      },
    }, async () => {}, undefined, proofs)
    const listVtxos = indexer.getVtxos.bind(indexer)
    const refundFailure = new Error('Unrelated order index unavailable')
    const orderReads = jest.spyOn(indexer, 'getVtxos').mockImplementation(async options => {
      if (options?.scripts?.includes(hex.encode(order.pkScript)) && options.spendableOnly) throw refundFailure
      return listVtxos(options)
    })
    try {
      for (const batch of [true, false]) {
        held = true
        cache.clear()
        const returningKeeper = replay(batch)
        try {
          const marker = batch ? { rejectedBatch: attempted } : { admissionRejectedAt: rejectedAt }
          expect(await returningKeeper.state()).toMatchObject({ status: 'paused', recent: [], ...marker })
          await expect(returningKeeper.tick()).rejects.toBe(refundFailure)
          expect(await returningKeeper.state()).toMatchObject({ status: 'ready', recent: [queuedReceipt] })
          expect(held).toBe(false)
          expect(proofs.status().rejectedBatches).toBe(0)
        } finally { returningKeeper.stop() }
      }
    } finally { orderReads.mockRestore() }

    const refundOutpoint = { txid: refunded.txid!, vout: 0 }
    const readRefund = () => indexer.getVtxos({ outpoints: [refundOutpoint], spendableOnly: false })
    const refundDeadline = Date.now() + 10_000
    let { vtxos: returned } = await readRefund()
    while (!returned.length && Date.now() < refundDeadline) {
      await sleep(250)
      returned = (await readRefund()).vtxos
    }
    expect(returned).toEqual([expect.objectContaining({
      ...refundOutpoint, value: extra.coin.value, script: '5120' + hex.encode(extra.ticket.subarray(0, 32)),
    })])
    expect(await receiptFor(bettorB, expensive)).toBe('refunded')
    const afterRefund = await head(settledHead.coin)
    expect(afterRefund.coin.txid).toBe(settledHead.coin.txid)
    expect(afterRefund.state).toEqual(settledHead.state)
    const activity = await readPoolActivity(keeper, descriptor, poolGameSnapshot(afterRefund), { requireCurrent: true })
    expect(activity).toMatchObject({
      head: afterRefund.coin.txid, initialSupply: snapshot.supply, supply: snapshot.supply,
      initialSats: String(initialNav), lockedStakeSats: '0',
      gamePnlSats: String(afterRefund.state.navSats - BigInt(initialNav)),
    })
  } finally {
    for (const client of clients) client.dispose()
    for (const wallet of wallets) await wallet.dispose()
  }
}, 180_000)

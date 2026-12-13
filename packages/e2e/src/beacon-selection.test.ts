import { arkade, ArkError, SingleKey, Transaction, type Wallet } from '@arkade-os/sdk'
import { QUICKNET } from '@arkade-os/spellbook/quicknet'
import { base64, hex } from '@scure/base'
import { PoolIndexer } from 'arkade-coinflip/dist/pool-indexer.js'
import {
  BeaconOrderRetries, discoverBeaconOrders, executeBeaconStep, quoteBeaconBet, recoverBeaconReceipt, refundNextBeaconOrder, stageBeaconOrder, verifyFlipReceipt,
} from 'arkade-coinflip/dist/beacon-vault'
import { timeOfRound } from 'arkade-coinflip/dist/beacon'
import {
  bootstrapPool, createPoolGameVault, readPoolGamePosition, type PoolBootstrapJournal,
} from 'arkade-coinflip/dist/pool-game-vault'
import { createTestWallet, fundWallet, regtest, sleep } from './helpers'
import { waitForIndexedResult, waitForVaultHead } from './test-helpers/await-beacon-index'

async function recoverWithHeldFinalizeReply(
  provider: Wallet['arkProvider'],
  operation: 'admission' | 'settlement' | 'refund',
  run: () => ReturnType<typeof executeBeaconStep>,
  spentHead?: { indexer: NonNullable<arkade.Arkade['indexer']>; txid: string; vout: number },
) {
  const finalize = provider.finalizeTx.bind(provider), submit = jest.spyOn(provider, 'submitTx')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let finalizedTxid: string | undefined
  let replied = false
  const response: { held?: Promise<void>; heldIndex?: Promise<unknown> } = {}
  const finalizing = jest.spyOn(provider, 'finalizeTx').mockImplementationOnce((...args) => {
    response.held = (async () => {
      await finalize(...args)
      finalizedTxid = args[0]
      await gate
      replied = true
    })()
    return response.held
  })
  let exactReads = 0, indexReplyHeld = false, indexReplied = false
  const indexReads = spentHead && jest.spyOn(spentHead.indexer, 'getVtxos')
  const fetch = globalThis.fetch
  const http = spentHead && jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    const points = url.searchParams.getAll('outpoints')
    const match = finalizedTxid && url.origin === new URL(regtest.ark).origin && url.pathname === '/v1/indexer/vtxos' &&
      points.length === 1 && points[0] === spentHead.txid + ':' + spentHead.vout
    if (!match || ++exactReads !== 1) return fetch(input, init)
    const res = await fetch(input, init)
    const json = res.json.bind(res)
    // Keep the SDK's shared VTXO promise unresolved until a second HTTP request proves the spend.
    jest.spyOn(res, 'json').mockImplementationOnce(() => response.heldIndex = (async () => {
      indexReplyHeld = true
      await gate
      indexReplied = true
      return json()
    })())
    return res
  })
  const transactionReads = spentHead && jest.spyOn(spentHead.indexer, 'getVirtualTxs')
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Held ${operation} was not recovered from the index`)), 12_000)
      }),
    ])
    expect(finalizedTxid).toMatch(/^[a-f0-9]{64}$/)
    expect(result.txid).toBe(finalizedTxid)
    expect(replied).toBe(false)
    expect(submit).toHaveBeenCalledTimes(1)
    expect(finalizing).toHaveBeenCalledTimes(1)
    if (indexReads && transactionReads) {
      expect(exactReads).toBeGreaterThanOrEqual(2)
      expect(indexReplyHeld).toBe(true)
      expect(indexReplied).toBe(false)
      const outputReadCount = indexReads.mock.calls.length
      const transactionReadCount = transactionReads.mock.calls.length
      release()
      await Promise.all([response.held, response.heldIndex])
      await sleep(0)
      expect(indexReplied).toBe(true)
      expect(indexReads).toHaveBeenCalledTimes(outputReadCount)
      expect(transactionReads).toHaveBeenCalledTimes(transactionReadCount)
      expect(submit).toHaveBeenCalledTimes(1)
      expect(finalizing).toHaveBeenCalledTimes(1)
    }
    return result
  } finally {
    clearTimeout(timer)
    release()
    if (finalizedTxid) await response.held
    if (indexReplyHeld) await response.heldIndex
    transactionReads?.mockRestore()
    http?.mockRestore()
    indexReads?.mockRestore()
    finalizing.mockRestore()
    submit.mockRestore()
  }
}

it('skips a rejected refund during guarded recovery, then settles the eligible batches', async () => {
  const url = regtest.ark
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(url).hostname)
  const wallets: Wallet[] = []
  const clients: arkade.Arkade[] = []
  const initialNav = 600_000, edgeBps = 100, exposureBps = 2000
  try {
    for (const sats of [700_000, 50_000]) {
      const wallet = await createTestWallet(SingleKey.fromRandomBytes())
      wallets.push(wallet)
      expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
      await fundWallet(wallet, sats)
      const indexer = clients.length ? wallet.indexerProvider : new PoolIndexer(url)
      clients.push(await arkade.Arkade.connect({ arkade: wallet.arkProvider, indexer, network: wallet.network }))
    }
    const [founder, bettor] = wallets
    const [keeper, player] = clients
    let journal: PoolBootstrapJournal | undefined
    const { descriptor, snapshot } = await bootstrapPool(founder, {
      name: 'Arcade batch selection regtest', network: 'regtest', operatorUrl: url, initialNavSats: String(initialNav),
      operatorFeeBps: 0, minHouseEdgeBps: edgeBps, maxStakeBps: exposureBps,
      beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75, admissionProof: 1 },
    }, { load: async () => journal, save: async next => { journal = structuredClone(next) } })
    const vault = createPoolGameVault(keeper, descriptor)
    const head = (txid: string) =>
      waitForVaultHead(() => readPoolGamePosition(vault, descriptor, founder.indexerProvider), { txid, vout: 0 })
    const originalHead = await head(snapshot.outpoint.txid)
    expect(originalHead.state.navSats).toBe(BigInt(initialNav))

    const readQueue = () => discoverBeaconOrders(keeper, descriptor)
    const waitForOrder = (id: string) => waitForIndexedResult(
      `queued order ${id}`, async () => (await readQueue()).find(order => order.coin.txid === id),
    )
    const stage = (stake: number, code: number) => stageBeaconOrder(bettor, player, descriptor, stake, code, async () => {}, 120)
    const oldest = await stage(1000, 0)
    await waitForOrder(oldest)
    await sleep(1100)
    const lottery = await stage(1900, 191)
    await waitForOrder(lottery)
    await sleep(1100)

    const laterCoins = []
    for (let i = 0; i < 5; i++) laterCoins.push(await stage(1000, i % 2))
    const waitForQueue = () => waitForIndexedResult('all seven queued orders', async () => {
      const orders = await readQueue()
      return orders.length === 7 ? orders : undefined
    })
    const queue = await waitForQueue()
    const readTxs = keeper.indexer!.getVirtualTxs.bind(keeper.indexer)
    const mixed = jest.spyOn(keeper.indexer!, 'getVirtualTxs').mockImplementationOnce(async ids => {
      const page = await readTxs(ids)
      return { ...page, txs: ['not a PSBT', ...page.txs] }
    })
    try {
      expect((await readQueue()).map(order => order.coin.txid)).toEqual(queue.map(order => order.coin.txid))
      expect(mixed).toHaveBeenCalled()
    } finally { mixed.mockRestore() }
    expect(queue.slice(0, 2).map(o => o.coin.txid)).toEqual([oldest, lottery])
    expect(queue.slice(2).map(o => o.coin.txid).sort()).toEqual([...laterCoins].sort())
    const coins = queue.filter(o => o.coin.txid !== lottery)
    const lotteryExposure = quoteBeaconBet(1900, 191, edgeBps).exposureSats
    expect(lotteryExposure).toBe(118484)
    // Plain FIFO takes the coin and lottery, leaving too little exposure for any remaining wager.
    const left = Math.floor(initialNav * exposureBps / 10_000) - 1000 - lotteryExposure
    expect(left).toBe(516)
    expect(laterCoins).toHaveLength(5)

    const expiring: string[] = []
    for (const stake of [500, 600]) {
      expiring.push(await stageBeaconOrder(bettor, player, descriptor, stake, 0, async () => {}, 3))
    }
    const [blocked, expired] = await waitForIndexedResult('both expiring orders', async () => {
      const orders = (await readQueue()).filter(order => expiring.includes(order.coin.txid))
      return orders.length === 2 ? orders : undefined
    })
    const remaining = Math.max(blocked.expires, expired.expires) * 1000 + 1000 - Date.now()
    if (remaining > 0) await sleep(remaining)

    const retries = new BeaconOrderRetries()
    const refundError = new Error('Rejected first refund')
    const rejectRefund = jest.spyOn(founder.arkProvider, 'submitTx').mockRejectedValueOnce(refundError)
    try {
      await expect(executeBeaconStep(keeper, descriptor, { recoveryOnly: true, retries })).rejects.toThrow(refundError)
      expect(rejectRefund).toHaveBeenCalledTimes(1)
    } finally { rejectRefund.mockRestore() }

    const onAdmissionProof = jest.fn()
    const admitScript = hex.encode(vault.unlock.admit({ arkadeScript: [34757129] }).fn.arkadeScript!)
    const admitsQuicknet = '4c6113' + QUICKNET.publicKey + '7b58d7d9a87b7b7b7ccc'
    const quicknetPush = admitScript.indexOf(admitsQuicknet)
    expect(quicknetPush).toBeGreaterThanOrEqual(0)
    const admitOpcode = (quicknetPush + admitsQuicknet.length) / 2 - 1
    const rejection = `INVALID_ARK_PSBT (1): input 0: failed to execute arkade script: script=1 opcode=OP_CHECKSIGFROMSTACK position=${admitOpcode}: unsupported pubkey scheme`
    const rejectAdmission = jest.spyOn(founder.arkProvider, 'submitTx').mockRejectedValueOnce(new Error(rejection))
    const refund = await executeBeaconStep(keeper, descriptor, { onAdmissionProof, retries })
      .finally(() => rejectAdmission.mockRestore())
    expect(onAdmissionProof.mock.calls).toEqual([['rejected']])
    expect(refund.action).toBe('refunded')
    const refundOutput = await waitForIndexedResult('refund output', async () => {
      const { vtxos } = await founder.indexerProvider.getVtxos({ outpoints: [{ txid: refund.txid!, vout: 0 }], spendableOnly: false })
      return vtxos.find(({ txid, vout }) => txid === refund.txid && vout === 0)
    })
    expect(refundOutput).toMatchObject({ value: expired.coin.value, script: '5120' + hex.encode(expired.ticket.subarray(0, 32)) })
    expect(await waitForIndexedResult('expired order receipt', () => recoverBeaconReceipt(player, descriptor, expired.coin.txid)))
      .toBe('refunded')
    expect(await recoverBeaconReceipt(player, descriptor, blocked.coin.txid)).toBeUndefined()
    const refundRecovery = new BeaconOrderRetries()
    const retriedRefund = await recoverWithHeldFinalizeReply(founder.arkProvider, 'refund',
      () => executeBeaconStep(keeper, descriptor, { recoveryOnly: true, retries: refundRecovery }))
    expect(retriedRefund.action).toBe('refunded')
    expect(await waitForIndexedResult('retried order receipt', () => recoverBeaconReceipt(player, descriptor, blocked.coin.txid)))
      .toBe('refunded')
    const afterRefund = await head(snapshot.outpoint.txid)
    expect(afterRefund.state).toEqual(originalHead.state)
    expect(afterRefund.coin.value).toBe(originalHead.coin.value)
    expect((await waitForQueue()).map(order => order.coin.txid)).toEqual(queue.map(order => order.coin.txid))

    onAdmissionProof.mockClear()
    const admissionRecovery = new BeaconOrderRetries()
    const admit = await recoverWithHeldFinalizeReply(founder.arkProvider, 'admission',
      () => executeBeaconStep(keeper, descriptor, { onAdmissionProof, retries: admissionRecovery }))
    expect(onAdmissionProof.mock.calls).toEqual([['accepted']])
    expect(admit.action).toBe('admitted')
    const admitted = await head(admit.txid!)
    expect(admitted.state.phase).toBe('funded')
    expect(admitted.state.batch?.ticketsHex).toBe(coins.map(o => hex.encode(o.ticket)).join(''))
    expect(admitted.coin.value).toBe(initialNav + 330 + 6000)
    const milestones: { phase: string; round: number }[] = []
    expect(await recoverBeaconReceipt(player, descriptor, lottery, event => milestones.push(event))).toBeUndefined()
    expect(milestones).toEqual([])
    expect(await recoverBeaconReceipt(player, descriptor, oldest, event => milestones.push(event))).toBeUndefined()
    expect(milestones).toEqual([{ phase: 'admitted', round: admitted.state.batch!.round, headTxid: admitted.coin.txid,
      ticketHex: hex.encode(coins[0].ticket), admission: { orderTxid: oldest, round: admitted.state.batch!.round, code: 0, stakeSats: 1000, slot: 0 } }])
    await sleep(Math.max(0, timeOfRound(admitted.state.batch!.round) * 1000 - Date.now() + 1400))

    const settlementRecovery = new BeaconOrderRetries()
    const settle = await recoverWithHeldFinalizeReply(founder.arkProvider, 'settlement', async () => {
      const result = await executeBeaconStep(keeper, descriptor, { retries: settlementRecovery })
      expect(result.action).toBe('settled')
      expect(result.receipts?.map(r => r.orderTxid)).toEqual(coins.map(o => o.coin.txid))
      expect(result.receipts?.every(verifyFlipReceipt)).toBe(true)
      expect(await waitForIndexedResult('settlement receipt', () => recoverBeaconReceipt(player, descriptor, oldest)))
        .toEqual(result.receipts?.[0])
      return result
    }, { indexer: keeper.indexer!, txid: admitted.coin.txid, vout: admitted.coin.vout })
    const idle = await head(settle.txid!)
    expect(idle.state.phase).toBe('idle')
    expect(idle.state.navSats * BigInt(exposureBps) / 10_000n).toBeGreaterThanOrEqual(BigInt(lotteryExposure))
    expect(await recoverBeaconReceipt(player, descriptor, lottery)).toBeUndefined()

    const deferred = await executeBeaconStep(keeper, descriptor)
    expect(deferred.action).toBe('admitted')
    const next = await head(deferred.txid!)
    expect(next.state.batch?.ticketsHex).toBe(hex.encode(queue[1].ticket))
    await sleep(Math.max(0, timeOfRound(next.state.batch!.round) * 1000 - Date.now() + 1400))

    const settledLottery = await executeBeaconStep(keeper, descriptor)
    expect(settledLottery.action).toBe('settled')
    expect(settledLottery.receipts?.map(r => r.orderTxid)).toEqual([lottery])
    const receipt = await waitForIndexedResult('deferred lottery receipt', () => {
      milestones.length = 0
      return recoverBeaconReceipt(player, descriptor, lottery, event => milestones.push(event))
    })
    expect(milestones).toEqual([
      { phase: 'admitted', round: next.state.batch!.round },
      { phase: 'verifying', round: next.state.batch!.round },
    ])
    expect(receipt).toEqual(settledLottery.receipts?.[0])
    expect(receipt !== 'refunded' && verifyFlipReceipt(receipt)).toBe(true)
    await head(settledLottery.txid!)

    const queuedCoins = []
    for (let i = 0; i < 7; i++) queuedCoins.push(await stage(1000, i % 2))
    const coinQueue = await waitForQueue()
    const queueIds = coinQueue.map(o => o.coin.txid)
    expect([...queueIds].sort()).toEqual([...queuedCoins].sort())
    const oldestSix = queueIds.slice(0, 6), deferredId = queueIds[0]

    const reads = jest.spyOn(keeper.indexer!, 'getVirtualTxs')
    let first
    let fetchedOrderIds: string[]
    try {
      const failOne = 'INVALID_ARK_PSBT (1): input 1: failed to execute arkade script: rejected ticket'
      const denied = jest.spyOn(founder.arkProvider, 'submitTx').mockRejectedValueOnce(new Error(failOne))
      try {
        await expect(executeBeaconStep(keeper, descriptor, { retries })).rejects.toThrow(failOne)
      } finally { denied.mockRestore() }
      fetchedOrderIds = reads.mock.calls.flatMap(([ids]) => ids).filter(id => queueIds.includes(id))
      first = await executeBeaconStep(keeper, descriptor, { retries })
    } finally { reads.mockRestore() }
    expect(first.action).toBe('admitted')

    async function settleCoins(txid: string, orders: typeof coinQueue) {
      const position = await head(txid)
      expect(position.state.batch?.ticketsHex).toBe(orders.map(o => hex.encode(o.ticket)).join(''))
      await sleep(Math.max(0, timeOfRound(position.state.batch!.round) * 1000 - Date.now() + 1400))
      const result = await executeBeaconStep(keeper, descriptor)
      expect(result.action).toBe('settled')
      expect(result.receipts?.map(r => r.orderTxid)).toEqual(orders.map(o => o.coin.txid))
      expect(result.receipts?.every(verifyFlipReceipt)).toBe(true)
      expect((await head(result.txid!)).state.phase).toBe('idle')
      return result
    }

    await settleCoins(first.txid!, coinQueue.slice(1))
    await waitForOrder(deferredId)
    expect(await recoverBeaconReceipt(player, descriptor, deferredId)).toBeUndefined()
    const final = await executeBeaconStep(keeper, descriptor)
    expect(final.action).toBe('admitted')
    const settledLast = await settleCoins(final.txid!, [coinQueue[0]])
    expect(await waitForIndexedResult('last coin receipt', () => recoverBeaconReceipt(player, descriptor, deferredId)))
      .toEqual(settledLast.receipts?.[0])
    expect(fetchedOrderIds).toEqual(oldestSix)

    const newOrders = new Set<string>()
    for (const stake of [700, 800]) {
      newOrders.add(await stageBeaconOrder(bettor, player, descriptor, stake, 0, async () => {}, 3))
    }
    const [held, independent] = await waitForIndexedResult('orders for concurrent refund', async () => {
      const orders = (await readQueue()).filter(order => newOrders.has(order.coin.txid))
      return orders.length === 2 ? orders : undefined
    })
    const untilExpired = Math.max(held.expires, independent.expires) * 1000 + 1000 - Date.now()
    if (untilExpired > 0) await sleep(untilExpired)
    const waiting = new BeaconOrderRetries({ waitForRefundMs: 200 })
    const before = await head(settledLast.txid!)
    const submit = founder.arkProvider.submitTx.bind(founder.arkProvider)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started: { held?: ReturnType<typeof submit> } = {}
    const submitting = jest.spyOn(founder.arkProvider, 'submitTx').mockImplementationOnce((...args) => {
      started.held = gate.then(() => submit(...args))
      return started.held
    })
    const indexedRefund = (orderId: string) => waitForIndexedResult(
      `refund for ${orderId}`, () => recoverBeaconReceipt(player, descriptor, orderId),
    )
    try {
      expect(await refundNextBeaconOrder(keeper, descriptor, waiting)).toEqual({ action: 'waiting' })
      expect(submitting).toHaveBeenCalledTimes(1)
      const nextRefund = await refundNextBeaconOrder(keeper, descriptor, waiting)
      expect(['waiting', 'refunded']).toContain(nextRefund.action)
      expect(await indexedRefund(independent.coin.txid)).toBe('refunded')
      expect(await recoverBeaconReceipt(player, descriptor, held.coin.txid)).toBeUndefined()
      expect(await refundNextBeaconOrder(keeper, descriptor, waiting)).toEqual({ action: 'waiting' })
      expect(submitting).toHaveBeenCalledTimes(2)
      release()
      expect(await indexedRefund(held.coin.txid)).toBe('refunded')
      const after = await head(settledLast.txid!)
      expect(after.state).toEqual(before.state)
      expect(after.coin.value).toBe(before.coin.value)
      expect(submitting).toHaveBeenCalledTimes(2)
    } finally {
      release()
      await started.held?.then(() => indexedRefund(held.coin.txid)).catch(() => {})
      submitting.mockRestore()
    }

    const healthy = await stage(1000, 0)
    const healthyOrder = await waitForOrder(healthy)
    const rejected = await stageBeaconOrder(bettor, player, descriptor, 600, 1, async () => {}, 14)
    const rejectedOrder = await waitForOrder(rejected)
    const isolatedRetries = new BeaconOrderRetries()
    onAdmissionProof.mockClear()
    const deniedProof = jest.spyOn(founder.arkProvider, 'submitTx').mockImplementationOnce(async (psbt, checkpoints) => {
      const admission = Transaction.fromPSBT(base64.decode(psbt))
      const checkpoint = checkpoints.map(encoded => Transaction.fromPSBT(base64.decode(encoded)))
        .find(tx => hex.encode(tx.getInput(0).txid!) === rejected)
      expect(checkpoint).toBeDefined()
      expect(admission.inputsLength).toBe(3)
      const input = [1, 2].find(i => hex.encode(admission.getInput(i).txid!) === checkpoint!.id)
      expect(input).toBeDefined()
      throw new ArkError(1,
        `input ${input}: failed to execute arkade script: script=1 opcode=OP_CHECKSIGFROMSTACK position=425: unsupported pubkey scheme`,
        'INVALID_ARK_PSBT', { tx: psbt })
    })
    try {
      await expect(executeBeaconStep(keeper, descriptor, { onAdmissionProof, retries: isolatedRetries }))
        .rejects.toThrow('unsupported pubkey scheme')
      expect(deniedProof).toHaveBeenCalledTimes(1)
      expect(onAdmissionProof).not.toHaveBeenCalled()
    } finally { deniedProof.mockRestore() }
    expect(isolatedRetries.ready('admit', rejected)).toBe(false)
    expect(isolatedRetries.ready('refund', rejected)).toBe(true)
    expect(isolatedRetries.ready('admit', healthy)).toBe(true)
    const admittedHealthy = await executeBeaconStep(keeper, descriptor, { onAdmissionProof, retries: isolatedRetries })
    expect(admittedHealthy.action).toBe('admitted')
    expect(onAdmissionProof.mock.calls).toEqual([['accepted']])
    await settleCoins(admittedHealthy.txid!, [healthyOrder])
    expect(await recoverBeaconReceipt(player, descriptor, rejected)).toBeUndefined()
    await sleep(Math.max(0, rejectedOrder.expires * 1000 + 1000 - Date.now()))
    expect((await refundNextBeaconOrder(keeper, descriptor, isolatedRetries)).action).toBe('refunded')
    expect(await indexedRefund(rejected)).toBe('refunded')
  } finally {
    for (const client of clients) client.dispose()
    for (const wallet of wallets) await wallet.dispose()
  }
}, 210_000)

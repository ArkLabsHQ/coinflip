import { arkade, isVtxoSpent, SingleKey, type Wallet } from '@arkade-os/sdk'
import { base64 } from '@scure/base'
import { EvmnetProofUnavailableError } from '@arkade-os/spellbook/drand'
import { readArcadeRound } from 'arkade-coinflip/dist/beacon-receipt.js'
import {
  executeBeaconStep, recoverBeaconReceipt, timeOfBeaconRound, verifyFlipReceipt, verifyIndexedBeaconReceipt,
} from 'arkade-coinflip/dist/beacon-vault.js'
import { directRequest, relayDirectWager } from 'arkade-coinflip/dist/direct-relay.js'
import { directFundingWindow, stageDirectWager, type DirectStage } from 'arkade-coinflip/dist/direct-wager.js'
import { buildElasticLiquidityFill, buildElasticScale } from 'arkade-coinflip/dist/elastic-liquidity.js'
import { readLiquidityOrder, recoverLiquidityOutcome, stageLiquidityOrder } from 'arkade-coinflip/dist/liquidity-input.js'
import { readPoolActivity, readRetiredPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import {
  bootstrapPool, createPoolGameVault, poolGameSnapshot, readPoolGamePosition, type PoolBootstrapJournal,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { elasticDescriptors, POOL_RESERVE_SATS, POOL_SHARE_UNITS_PER_SAT } from 'arkade-coinflip/dist/pool-protocol.js'
import { createTestWallet, fundWallet, regtest, sleep } from './helpers'
import { waitForIndexedResult, waitForVaultHead } from './test-helpers/await-beacon-index'

it('prices two partial burns at total NAV across four wagers, preserves the stalled ticket and reuses an idle lane', async () => {
  const wallets: Wallet[] = [], clients: arkade.Arkade[] = []
  try {
    for (let i = 0; i < 6; i++) {
      const wallet = await createTestWallet(SingleKey.fromRandomBytes())
      wallets.push(wallet)
      expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
      clients.push(await arkade.Arkade.connect({
        arkade: wallet.arkProvider, indexer: wallet.indexerProvider, network: wallet.network,
        identity: i === 0 ? wallet.identity : undefined,
      }))
    }
    const [founder, later, ...players] = wallets, [keeper, reader, ...users] = clients
    const indexer = founder.indexerProvider
    await fundWallet(founder, 250_000)
    const recipients = await Promise.all(players.map(async w => ({ address: await w.getAddress(), amount: 25_000 })))
    await founder.send({ recipients: [{ address: await later.getAddress(), amount: 25_000 }, ...recipients] })
    await Promise.all(wallets.slice(1).map(w => waitForIndexedResult('funded wallet', async () =>
      (await w.getBalance()).available === 25_000 ? true : undefined)))
    let journal: PoolBootstrapJournal | undefined
    const { descriptor, snapshot } = await bootstrapPool(founder, {
      name: 'Partial LP regtest', network: 'regtest', operatorUrl: regtest.ark, initialNavSats: '100000',
      minHouseEdgeBps: 100, maxStakeBps: 2000,
      beacon: {
        games: 2, admissionProof: 1, atomicLiquidity: 1, directAdmission: 1, pairedDirect: 1, drand: 'evmnet',
        fastSettlement: 1, elasticDirect: 1, partialFill: 1, depositFeeBps: 50, withdrawalFeeBps: 75,
      },
    }, { load: async () => journal, save: async saved => { journal = structuredClone(saved) } })
    const vaults = elasticDescriptors(descriptor), games = vaults.slice(1)
    const [cash, ...slots] = vaults.map(d => {
      const vault = createPoolGameVault(keeper, d)
      return () => readPoolGamePosition(vault, d, indexer)
    })
    const shares = (count: bigint) => waitForIndexedResult('owned shares', async () =>
      (await founder.getSpendableVtxos({ requireSynced: true })).find(coin =>
        coin.assets?.length === 1 && coin.assets[0].assetId === descriptor.shareAssetId && coin.assets[0].amount === count))
    let bank = await waitForVaultHead(cash, snapshot.outpoint)
    const resize = async (lane: number, amount = 0n) => {
      const { txid } = await buildElasticScale(keeper, descriptor, bank, (await slots[lane]())!, lane, amount).send()
      bank = await waitForVaultHead(cash, { txid, vout: 0 })
      expect((await waitForVaultHead(slots[lane], { txid, vout: 1 })).state.navSats).toBe(amount)
    }
    for (let i = 0; i < 4; i++) await resize(i, 20_000n)
    const report = () => readPoolActivity(reader, descriptor, poolGameSnapshot(bank))
    let nav = 100_000n, supply = nav * POOL_SHARE_UNITS_PER_SAT, withdrawn = 0n, fees = 0n
    expect(bank.state).toMatchObject({ activeCount: 4, navSats: 20_000n, supply })
    const save = jest.fn(async () => {})
    await expect(stageLiquidityOrder(founder, keeper, descriptor, 'deposit', 500n, 1n, save, 90,
      undefined, undefined, undefined, 'partial')).rejects.toThrow()
    expect(save).not.toHaveBeenCalled()

    const admit = async (i: number, wallet: Wallet, client: arkade.Arkade) => {
      const bet = await stageDirectWager(wallet, client, games[i], 500, i % 2 ? 'tails' : 'heads', async () => {})
      expect(await relayDirectWager(founder, keeper, games[i], directRequest(bet))).toBe(bet.arkTxid)
      const head = await waitForVaultHead(slots[i], { txid: bet.arkTxid, vout: 0 })
      expect(head.state.batch).toEqual({ round: bet.direct.round, ticketsHex: bet.direct.ticketHex })
      expect(BigInt(head.coin.value)).toBe(head.state.navSats + POOL_RESERVE_SATS + 500n)
      return bet
    }
    // Start near a new evmnet period so all four signatures have the full admission window.
    await sleep(directFundingWindow(Date.now(), 0).expires * 1000 - 3000 - Date.now())
    const bets = await Promise.all(games.map((_, i) => admit(i, players[i], users[i])))
    await Promise.all(clients.splice(2).map(c => c.dispose()))
    await Promise.all(wallets.splice(2).map(w => w.dispose()))
    expect(await report()).toMatchObject({ equitySats: '100000', lockedStakeSats: '2000', gamePnlSats: '0' })
    const elasticKeeper = { targets: () => [true, true, true, true], drain: jest.fn(), report: jest.fn() }
    const fill = async (orderTxid: string) => {
      const txid = await waitForIndexedResult('liquidity spend', async () => {
        const step = await executeBeaconStep(reader, descriptor, { elasticKeeper, refundOrders: false })
        if (step.action === 'liquidity') return step.txid
      })
      const outcome = await waitForIndexedResult('LP payout', () => recoverLiquidityOutcome(reader, descriptor, orderTxid))
      expect(outcome).toMatchObject({ refunded: false, txid })
      return outcome
    }
    const partial = async (pending: number) => {
      const before = await Promise.all(slots.map(async read => (await read())!))
      const request = 40_000n * POOL_SHARE_UNITS_PER_SAT
      const minimum = request * nav / supply * 99n / 100n
      const affordable = (bank.state.navSats * supply - 1n) / nav * nav / supply
      const burn = (affordable * supply + nav - 1n) / nav
      const gross = burn * nav / supply, fee = (gross * 75n + 9999n) / 10000n, payout = gross - fee
      expect(burn).toBeGreaterThan(0n)
      expect(burn).toBeLessThan(request)
      expect(payout * request).toBeGreaterThanOrEqual(minimum * burn)
      const lot = await shares(supply)
      const tooHigh = payout * request / burn + 1n
      await expect(stageLiquidityOrder(founder, keeper, descriptor, 'withdraw', request, tooHigh, save,
        120, lot, undefined, undefined, 'partial')).rejects.toThrow(/minimum/)
      expect(save).not.toHaveBeenCalled()
      const id = await stageLiquidityOrder(founder, keeper, descriptor, 'withdraw', request, minimum,
        async () => {}, 120, lot, undefined, undefined, 'partial')
      const order = await waitForIndexedResult('signed partial order', () => readLiquidityOrder(reader, descriptor, id))
      expect(order.order).toMatchObject({ partialFill: true, amount: request, minimum })
      expect(() => buildElasticLiquidityFill(reader, descriptor, bank, order, before.slice(1))).toThrow()
      if (pending === 4) {
        // Conserve satoshis while moving one extra sat out of the LP's payment.
        const { arkTx, checkpoints } = await buildElasticLiquidityFill(reader, descriptor, bank, order, before).build()
        arkTx.updateOutput(0, { amount: arkTx.getOutput(0).amount! + 1n })
        arkTx.updateOutput(1, { amount: arkTx.getOutput(1).amount! - 1n })
        await expect(founder.arkProvider.submitTx(base64.encode(arkTx.toPSBT()), checkpoints.map(c => base64.encode(c.toPSBT()))))
          .rejects.toThrow(/failed to execute arkade script/i)
      }
      const result = await fill(id)
      expect(elasticKeeper.drain).not.toHaveBeenCalledWith(true)
      const memberSats = BigInt(lot.value) + payout
      expect(result).toMatchObject({ burnShares: burn, memberSats, memberShares: supply - burn })
      supply -= burn
      nav -= payout
      withdrawn += payout
      fees += fee
      expect(await shares(supply)).toMatchObject({ txid: result.txid, vout: 1, value: Number(memberSats), script: lot.script })
      const after = await waitForVaultHead(cash, { txid: result.txid, vout: 0 })
      expect(after.state).toMatchObject({ supply, activeCount: bank.state.activeCount, navSats: bank.state.navSats - payout })
      bank = after
      const carried = await Promise.all(slots.map((read, i) => waitForVaultHead(read, { txid: result.txid, vout: i + 2 })))
      for (const [i, head] of carried.entries()) {
        expect(head.coin.value).toBe(before[i].coin.value)
        expect(head.coin.script).toBe(before[i].coin.script)
        expect(head.state.navSats).toBe(before[i].state.navSats)
        expect(head.state.phase).toBe(before[i].state.phase)
        expect(head.state.batch).toEqual(before[i].state.batch)
      }
      const evidence = jest.fn()
      await expect(recoverBeaconReceipt(reader, games[3], bets[3].arkTxid, undefined, evidence)).resolves.toBeUndefined()
      expect(evidence).toHaveBeenLastCalledWith(expect.objectContaining({
        orderTxid: bets[3].arkTxid, admissionTxid: bets[3].arkTxid, headTxid: result.txid, headVout: 5, settlementTxid: null,
      }))
      const ledger = await report()
      expect(ledger).toMatchObject({
        supply: String(supply), equitySats: String(nav), withdrawalsSats: String(withdrawn),
        feesSats: String(fees), lockedStakeSats: String(pending * 500),
      })
      expect(ledger.events.filter(row => row.txid === result.txid)).toMatchObject([
        { kind: 'withdrawal', amountSats: String(payout), feeSats: String(fee) },
      ])
      return result.txid
    }
    const settle = async (i: number, bet: DirectStage, headTxid: string) => {
      const round = bet.direct.round
      await sleep(Math.max(0, timeOfBeaconRound(round, 'evmnet') * 1000 - Date.now()))
      await waitForIndexedResult('evmnet proof', async () => {
        try { return await readArcadeRound(round, { retryNotFound: true, timeoutMs: 8500 }, 'evmnet') }
        catch (error) {
          if (error instanceof EvmnetProofUnavailableError && error.round === round) return
          throw error
        }
      })
      const step = await waitForIndexedResult('game settlement', async () => {
        const result = await executeBeaconStep(keeper, games[i], { expectedRound: round, refundOrders: false })
        if (result.action === 'settled') return result
      })
      await waitForVaultHead(slots[i], { txid: step.txid!, vout: 0 })
      const [receipt] = step.receipts!
      expect(verifyFlipReceipt(receipt)).toBe(true)
      expect(receipt).toMatchObject({ orderTxid: bet.arkTxid, round, ticketHex: bet.direct.ticketHex, txid: step.txid })
      expect(await verifyIndexedBeaconReceipt(reader, games[i], receipt)).toMatchObject({
        orderTxid: bet.arkTxid, admissionTxid: bet.arkTxid, headTxid, settlementTxid: step.txid,
        ...(headTxid !== bet.arkTxid && { headVout: i + 2 }),
      })
      return receipt
    }
    const first = await partial(4)
    const settled = await Promise.all([0, 1, 2].map(i => settle(i, bets[i], first)))
    for (const receipt of settled) nav += 500n - BigInt(receipt.payoutSats)
    await resize(0)
    const second = await partial(1)
    const fifth = await admit(1, later, reader)
    expect(fifth.direct.headTxid).toBe(second)
    settled.push(await settle(1, fifth, fifth.arkTxid))
    expect((await slots[3]())!.coin).toMatchObject({ txid: second, vout: 5 })
    settled.push(await settle(3, bets[3], second))
    for (const receipt of settled.slice(3)) nav += 500n - BigInt(receipt.payoutSats)
    const ledger = await report()
    expect(ledger).toMatchObject({ equitySats: String(nav), stakedSats: '2500', lockedStakeSats: '0' })
    expect(ledger.events.filter(e => e.kind === 'settlement').map(e => e.txid).sort()).toEqual(settled.map(r => r.txid).sort())
    for (const lane of [1, 2, 3]) await resize(lane)
    expect(bank.state).toMatchObject({ activeCount: 0, navSats: nav, supply })
    const lot = await shares(supply)
    const closeId = await stageLiquidityOrder(founder, keeper, descriptor, 'withdraw', supply, nav, async () => {}, 90, lot)
    await waitForIndexedResult('final burn request', () => readLiquidityOrder(reader, descriptor, closeId))
    const close = await fill(closeId)
    expect(close).toMatchObject({ memberSats: nav + BigInt(lot.value), memberShares: 0n })
    expect(await readRetiredPoolActivity(reader, descriptor, {
      admissionTxid: bets[3].arkTxid, headTxid: second, settlementTxid: settled[4].txid, round: bets[3].direct.round,
    })).toMatchObject({
      burnTxid: close.txid, sharesBurned: String(supply), withdrawalsSats: String(withdrawn + nav), equitySats: '0', supply: '0',
    })
    expect(await Promise.all([cash(), ...slots.map(read => read())])).toEqual(Array(5).fill(undefined))
    const spent = await indexer.getVtxos({ outpoints: bets.map(bet => ({ txid: bet.arkTxid, vout: 0 })), spendableOnly: false })
    expect(spent.vtxos).toHaveLength(4)
    expect(spent.vtxos.every(coin => isVtxoSpent(coin) && coin.arkTxId === first)).toBe(true)
  } finally {
    await Promise.allSettled(clients.map(client => client.dispose()))
    await Promise.allSettled(wallets.map(wallet => wallet.dispose()))
  }
}, 180_000)

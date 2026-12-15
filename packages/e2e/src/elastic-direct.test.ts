import { arkade, isVtxoSpent, SingleKey, type Wallet } from '@arkade-os/sdk'
import { EvmnetProofUnavailableError } from '@arkade-os/spellbook/evmnet'
import { readArcadeRound } from 'arkade-coinflip/dist/beacon-receipt.js'
import {
  createBeaconReceiptReader, executeBeaconStep, recoverCheckedAdmission, recoverIndexedBeaconBatch,
  timeOfBeaconRound, verifyFlipReceipt, verifyIndexedBeaconReceipt,
} from 'arkade-coinflip/dist/beacon-vault.js'
import { directRequest, relayDirectWager } from 'arkade-coinflip/dist/direct-relay.js'
import { stageDirectWager } from 'arkade-coinflip/dist/direct-wager.js'
import { buildElasticScale } from 'arkade-coinflip/dist/elastic-liquidity.js'
import { readLiquidityOrder, recoverLiquidityOutcome, stageLiquidityOrder } from 'arkade-coinflip/dist/liquidity-input.js'
import { matchesPoolActivity, readPoolActivity, readPoolLotCosts, readRetiredPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import {
  bootstrapPool, createPoolGameVault, poolGameSnapshot, readPoolGamePosition, type PoolBootstrapJournal,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { elasticDescriptors, POOL_RESERVE_SATS } from 'arkade-coinflip/dist/pool-protocol.js'
import { quoteVaultDeposit, quoteVaultWithdrawal } from 'arkade-coinflip/dist/token-vault/index.js'
import { createTestWallet, fundWallet, regtest, sleep } from './helpers'
import { waitForIndexedResult, waitForVaultHead } from './test-helpers/await-beacon-index'

it('opens four games, exits liquid cash with one game stalled, settles it and closes all five controls', async () => {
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
    const [founder, member, ...players] = wallets, [keeper, subscriber, ...users] = clients
    const indexer = founder.indexerProvider
    await fundWallet(founder, 250_000)
    const recipients = await Promise.all(players.map(async wallet => ({ address: await wallet.getAddress(), amount: 25_000 })))
    await founder.send({ recipients: [{ address: await member.getAddress(), amount: 25_000 }, ...recipients] })
    await Promise.all(wallets.slice(1).map(wallet => waitForIndexedResult('funded test wallet', async () =>
      (await wallet.getBalance()).available === 25_000 ? true : undefined)))
    let journal: PoolBootstrapJournal | undefined
    const { descriptor, snapshot } = await bootstrapPool(founder, {
      name: 'Elastic regtest', network: 'regtest', operatorUrl: regtest.ark, initialNavSats: '100000',
      minHouseEdgeBps: 100, maxStakeBps: 2000,
      beacon: {
        games: 2, admissionProof: 1, atomicLiquidity: 1, directAdmission: 1, pairedDirect: 1, drand: 'evmnet',
        fastSettlement: 1, elasticDirect: 1, depositFeeBps: 50, withdrawalFeeBps: 75,
      },
    }, { load: async () => journal, save: async saved => { journal = structuredClone(saved) } })
    const vaults = elasticDescriptors(descriptor)
    expect(new Set(vaults.map(d => d.controlAssetId)).size).toBe(5)
    expect(new Set(vaults.map(d => d.shareAssetId)).size).toBe(1)
    const [, ...games] = vaults
    const [cash, ...slots] = vaults.map(d => {
      const contract = createPoolGameVault(keeper, d)
      return () => readPoolGamePosition(contract, d, indexer)
    })
    const shareCoin = (wallet: Wallet, shares: bigint) => waitForIndexedResult('owned shares', async () =>
      (await wallet.getSpendableVtxos({ requireSynced: true })).find(coin =>
        coin.assets?.length === 1 && coin.assets[0].assetId === descriptor.shareAssetId && coin.assets[0].amount === shares))
    const elasticKeeper = { targets: () => [true, true, true, true], drain: jest.fn(), report: jest.fn() }
    const change = (client = subscriber) => waitForIndexedResult('elastic transition', async () => {
      const step = await executeBeaconStep(client, descriptor, { elasticKeeper, refundOrders: false })
      if (step.action === 'liquidity') return step.txid
    })
    const stepBank = async (client = subscriber) => waitForVaultHead(cash, { txid: await change(client), vout: 0 })
    const fill = async (txid: string) => {
      await waitForIndexedResult('indexed order', () => readLiquidityOrder(keeper, descriptor, txid))
      const committed = await change()
      const result = await waitForIndexedResult('indexed LP outcome', () => recoverLiquidityOutcome(keeper, descriptor, txid))
      expect(result).toMatchObject({ refunded: false, txid: committed })
      return result
    }
    const initial = await waitForVaultHead(cash, snapshot.outpoint)
    expect(initial.state).toMatchObject({ activeCount: 0, navSats: 100_000n })
    const report = async () => readPoolActivity(keeper, descriptor, poolGameSnapshot((await cash())!))
    expect(await report()).toMatchObject({ equitySats: '100000', gamePnlSats: '0', events: [{ kind: 'seed' }] })
    const parked = await slots[0]()
    await expect(buildElasticScale(subscriber, descriptor, initial, parked!, 0, 20_000n).send())
      .rejects.toThrow(/external leaf signatures/)
    for (const [i, slot] of slots.entries()) {
      const bank = await stepBank(keeper)
      const game = await waitForVaultHead(slot, { txid: bank.coin.txid, vout: 1 })
      expect(game.state).toMatchObject({ phase: 'idle', navSats: 20_000n })
      expect(bank.state).toMatchObject({ activeCount: i + 1, navSats: 100_000n - BigInt(i + 1) * 20_000n })
    }

    expect(await report()).toMatchObject({ equitySats: '100000', gamePnlSats: '0', events: [{ kind: 'seed' }] })
    const stake = 500
    const idle = (await slots[0]())!
    const abandoned = await stageDirectWager(member, subscriber, games[0], stake, 'heads', async () => {})
    const missing = directRequest(abandoned), invalid = directRequest(abandoned)
    Reflect.deleteProperty(missing.inputs[0], 'checkpointSignature')
    const signature = invalid.inputs[0].checkpointSignature
    invalid.inputs[0].checkpointSignature = (signature[0] === '0' ? '1' : '0') + signature.slice(1)
    const submitted = jest.fn(), phase = jest.fn()
    for (const request of [missing, invalid]) {
      await expect(relayDirectWager(founder, keeper, games[0], request, submitted, phase)).rejects.toThrow()
    }
    expect(phase.mock.calls).toEqual([['inputs']])
    expect(submitted).not.toHaveBeenCalled()
    const retained = await indexer.getVtxos({
      outpoints: [{ txid: abandoned.arkTxid, vout: 0 }, ...abandoned.inputOutpoints], spendableOnly: false,
    })
    expect(retained.vtxos).toHaveLength(abandoned.inputOutpoints.length)
    expect(retained.vtxos.every(coin => !isVtxoSpent(coin))).toBe(true)
    expect((await waitForVaultHead(slots[0], idle.coin)).state).toEqual(idle.state)
    const bets = await Promise.all(games.map(async (game, i) => {
      const bet = await stageDirectWager(players[i], users[i], game, stake, i % 2 ? 'tails' : 'heads', async () => {})
      const accepted = await relayDirectWager(founder, keeper, game, directRequest(bet))
      expect(accepted).toBe(bet.arkTxid)
      return bet
    }))
    // No player remains connected to sign, settle or assist a withdrawal.
    await Promise.all(clients.splice(2).map(client => client.dispose()))
    await Promise.all(wallets.splice(2).map(wallet => wallet.dispose()))
    const funded = await Promise.all(slots.map((slot, i) => waitForVaultHead(slot, { txid: bets[i].arkTxid, vout: 0 })))
    for (const [i, game] of funded.entries()) {
      expect(game.state).toMatchObject({ phase: 'funded', batch: { round: bets[i].direct.round } })
      expect(BigInt(game.coin.value)).toBe(game.state.navSats + POOL_RESERVE_SATS + BigInt(stake))
      const inputs = await indexer.getVtxos({ outpoints: bets[i].inputOutpoints, spendableOnly: false })
      expect(inputs.vtxos).toHaveLength(bets[i].inputOutpoints.length)
      expect(inputs.vtxos.every(coin => coin.arkTxId === game.coin.txid && isVtxoSpent(coin))).toBe(true)
    }
    const watch = createBeaconReceiptReader(subscriber, undefined, { watch: true })
    const progress = jest.fn()
    const reads = jest.spyOn(member.indexerProvider, 'getVtxos')
    const queries = ({ txid, vout }: { txid: string; vout: number }) =>
      reads.mock.calls.filter(([query]) => query?.outpoints?.some(point => point.txid === txid && point.vout === vout))
    try {
      await expect(watch(games[0], bets[0].arkTxid, progress)).resolves.toBeUndefined()
      await expect(watch(games[0], bets[0].arkTxid, progress)).resolves.toBeUndefined()
      expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'admitted', headTxid: bets[0].arkTxid }))
      expect(queries(funded[0].coin)).toHaveLength(2)
      expect(queries(idle.coin)).toHaveLength(1)
    } finally { reads.mockRestore() }
    const pending = await report()
    expect(pending).toMatchObject({ equitySats: '100000', gamePnlSats: '0', lockedStakeSats: '2000',
      gameHeads: bets.map(bet => bet.arkTxid) })
    expect(pending.events.filter(e => e.kind === 'admission')).toHaveLength(4)
    const independentlyIndexed = await readPoolActivity(subscriber, games[3], poolGameSnapshot(funded[3]))
    expect(matchesPoolActivity(pending, independentlyIndexed)).toBe(true)
    expect(matchesPoolActivity(pending, { ...independentlyIndexed, equitySats: '100001' })).toBe(false)
    const bank = await cash()
    expect(() => buildElasticScale(keeper, descriptor, bank!, funded[3], 3, 0n)).toThrow(/pending/)
    const settlementTxids: string[] = []
    const settle = async (i: number) => {
      const round = bets[i].direct.round
      await sleep(Math.max(0, timeOfBeaconRound(round, 'evmnet') * 1000 - Date.now()))
      await waitForIndexedResult('published evmnet draw', async () => {
        try { return await readArcadeRound(round, { retryNotFound: true }, 'evmnet') }
        catch (error) {
          if (error instanceof EvmnetProofUnavailableError && error.round === round) return
          throw error
        }
      })
      const published = jest.fn()
      const step = await waitForIndexedResult('settled game', async () => {
        const result = await executeBeaconStep(keeper, games[i], { expectedRound: round, refundOrders: false,
          settlementWallet: i === 3 ? member : founder, onFastSettlement: published })
        if (result.action === 'settled') return result
      })
      if (i === 3) expect(published).not.toHaveBeenCalled()
      else expect(published).toHaveBeenCalledWith(step.txid, expect.any(Number))
      const settled = await waitForVaultHead(slots[i], { txid: step.txid!, vout: 0 })
      const [receipt] = step.receipts!
      settlementTxids[i] = receipt.txid
      expect(verifyFlipReceipt(receipt)).toBe(true)
      if (i === 0) expect(await waitForIndexedResult('settlement receipt', () => watch(games[i], bets[i].arkTxid))).toEqual(receipt)
      expect(await verifyIndexedBeaconReceipt(subscriber, games[i], receipt)).toMatchObject({
        orderTxid: bets[i].arkTxid, admissionTxid: bets[i].arkTxid, settlementTxid: step.txid,
      })
      expect(settled.state).toMatchObject({ phase: 'idle', navSats: funded[i].state.navSats + BigInt(stake - receipt.payoutSats) })
      return BigInt(stake - receipt.payoutSats)
    }
    // Keep game D funded and its control entirely outside the withdrawal transaction.
    const pnl = await Promise.all([0, 1, 2].map(settle))
    const free = pnl.reduce((n, d) => n + d, 80_000n)
    const burn = initial.state.supply / 10n
    const partial = quoteVaultWithdrawal(free, initial.state.supply, burn, 75)
    const lot = await shareCoin(founder, initial.state.supply)
    const request = await stageLiquidityOrder(founder, keeper, descriptor, 'withdraw', burn, partial.payoutSats,
      async () => {}, 90, lot, undefined, undefined, true)
    await waitForIndexedResult('cash-only request', () => readLiquidityOrder(keeper, descriptor, request))
    for (const remaining of [3, 2, 1]) expect((await stepBank()).state.activeCount).toBe(remaining)
    expect(elasticKeeper.drain).toHaveBeenLastCalledWith(true)
    const paid = await fill(request)
    expect(paid).toMatchObject({
      order: { cashOnly: true }, memberSats: partial.payoutSats + BigInt(lot.value), memberShares: partial.nextSupply,
    })
    expect((await slots[3]())?.coin.txid).toBe(bets[3].arkTxid)
    const merged = poolGameSnapshot((await slots[0]())!)
    expect(merged.outpoint.vout).toBe(1)
    await expect(recoverIndexedBeaconBatch(subscriber, games[0], merged, {
      txid: bets[0].arkTxid, round: bets[0].direct.round,
    })).resolves.toMatchObject([{ txid: settlementTxids[0], orderTxid: bets[0].arkTxid }])
    const admittedAt = poolGameSnapshot(funded[0]).admittedAt! * 1000
    await expect(recoverCheckedAdmission(subscriber, games[0], merged, admittedAt - 1))
      .resolves.toMatchObject([{ txid: settlementTxids[0], orderTxid: bets[0].arkTxid }])
    await expect(recoverCheckedAdmission(subscriber, games[0], merged, admittedAt)).resolves.toBeUndefined()
    expect(await report()).toMatchObject({
      equitySats: String(partial.nextNavSats + 20_000n), withdrawalsSats: String(partial.payoutSats),
      supply: String(partial.nextSupply), gamePnlSats: String(free - 80_000n), lockedStakeSats: '500',
    })
    const lastPnl = await settle(3)

    const nav = partial.nextNavSats + 20_000n + lastPnl
    const deposit = quoteVaultDeposit(nav, partial.nextSupply, 10_000n, 50)
    const depositId = await stageLiquidityOrder(member, subscriber, descriptor, 'deposit', 10_000n,
      deposit.mintedShares, async () => {}, 90)
    await waitForIndexedResult('deposit order', () => readLiquidityOrder(keeper, descriptor, depositId))
    expect((await stepBank()).state).toMatchObject({ navSats: nav, activeCount: 0 })
    expect((await fill(depositId)).memberShares).toBe(deposit.mintedShares)
    const shares = await shareCoin(member, deposit.mintedShares)
    expect(await readPoolLotCosts(keeper, descriptor, poolGameSnapshot((await cash())!), [
      { txid: shares.txid, vout: shares.vout, shares: deposit.mintedShares },
    ])).toEqual([10_000n])
    const withdraw = quoteVaultWithdrawal(deposit.nextNavSats, deposit.nextSupply, deposit.mintedShares, 75)
    const withdrawId = await stageLiquidityOrder(member, subscriber, descriptor, 'withdraw', deposit.mintedShares,
      withdraw.payoutSats, async () => {}, 90, shares)
    expect((await fill(withdrawId)).memberSats).toBe(withdraw.payoutSats + BigInt(shares.value))
    const ledger = await report()
    expect(ledger).toMatchObject({
      equitySats: String(withdraw.nextNavSats), stakedSats: '2000', gamePnlSats: String(free - 80_000n + lastPnl),
      depositsSats: '10000', withdrawalsSats: String(partial.payoutSats + withdraw.payoutSats), lockedStakeSats: '0',
      feesSats: String(partial.feeSats + deposit.feeSats + withdraw.feeSats), supply: String(partial.nextSupply),
    })
    const final = await shareCoin(founder, partial.nextSupply)
    const closeId = await stageLiquidityOrder(founder, keeper, descriptor, 'withdraw', partial.nextSupply,
      withdraw.nextNavSats, async () => {}, 90, final)
    const close = await fill(closeId)
    expect(close).toMatchObject({ memberSats: withdraw.nextNavSats + BigInt(final.value), memberShares: 0n })
    expect(ledger.events.filter(row => row.kind === 'settlement').map(row => row.txid).sort()).toEqual(settlementTxids.slice().sort())
    expect(await readRetiredPoolActivity(subscriber, descriptor)).toMatchObject({
      supply: '0', equitySats: '0', finalWithdrawalSats: String(withdraw.nextNavSats), burnTxid: close.txid,
      withdrawalsSats: String(partial.payoutSats + withdraw.payoutSats + withdraw.nextNavSats), gamePnlSats: ledger.gamePnlSats,
    })
    await expect(readRetiredPoolActivity(keeper, descriptor, {
      admissionTxid: bets[3].arkTxid, headTxid: bets[3].arkTxid, settlementTxid: settlementTxids[3], round: bets[3].direct.round,
    })).resolves.toMatchObject({ burnTxid: close.txid })
    expect(await Promise.all([cash(), ...slots.map(slot => slot())])).toEqual(Array(5).fill(undefined))
    const old = (await indexer.getVtxos({ outpoints: funded.map(g => g.coin), spendableOnly: false })).vtxos
    expect(old).toHaveLength(4)
    expect(old.every(isVtxoSpent)).toBe(true)
    const reserves = await indexer.getVtxos({ outpoints: [{ txid: close.txid, vout: 0 }], spendableOnly: false })
    expect(reserves.vtxos).toMatchObject([{ value: Number(5n * POOL_RESERVE_SATS), script: descriptor.operatorPayoutPkScript }])
  } finally {
    await Promise.allSettled(clients.map(client => client.dispose()))
    await Promise.allSettled(wallets.map(wallet => wallet.dispose()))
  }
}, 180_000)

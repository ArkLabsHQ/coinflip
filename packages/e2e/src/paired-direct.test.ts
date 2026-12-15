import { arkade, isVtxoSpent, SingleKey, type Wallet } from '@arkade-os/sdk'
import { EvmnetProofUnavailableError } from '@arkade-os/spellbook/evmnet'
import { readArcadeRound } from 'arkade-coinflip/dist/beacon-receipt.js'
import {
  executeBeaconStep, stageBeaconOrder, timeOfBeaconRound, verifyIndexedBeaconReceipt,
} from 'arkade-coinflip/dist/beacon-vault.js'
import { directRequest, relayDirectWager } from 'arkade-coinflip/dist/direct-relay.js'
import { stageDirectWager } from 'arkade-coinflip/dist/direct-wager.js'
import { recoverLiquidityOutcome, stageLiquidityOrder } from 'arkade-coinflip/dist/liquidity-input.js'
import { matchesPoolActivity, readPoolActivity, readPoolLotCosts, readRetiredPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import {
  bootstrapPool, createPoolGameVault, poolGameSnapshot, readPairedPoolSnapshots, readPoolGamePosition, type PoolBootstrapJournal,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { pairedDescriptors, POOL_RESERVE_SATS } from 'arkade-coinflip/dist/pool-protocol.js'
import { quoteVaultDeposit, quoteVaultWithdrawal } from 'arkade-coinflip/dist/token-vault/index.js'
import { withdrawalsOnly } from 'arkade-coinflip-server/dist/admin/retire.js'
import { createTestWallet, fundWallet, regtest, sleep } from './helpers'
import { waitForIndexedResult, waitForVaultHead } from './test-helpers/await-beacon-index'

it.each([true, false])('settles concurrent Direct games and deposits, redeems and closes one shared LP position (fast leaf %s)', async fast => {
  const wallets: Wallet[] = [], clients: arkade.Arkade[] = []
  try {
    for (let i = 0; i < 3; i++) {
      const wallet = await createTestWallet(SingleKey.fromRandomBytes())
      wallets.push(wallet)
      expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
      clients.push(await arkade.Arkade.connect({
        arkade: wallet.arkProvider, indexer: wallet.indexerProvider, network: wallet.network,
      }))
    }
    const [founder, member, player] = wallets, [keeper, memberClient, playerClient] = clients
    const indexer = founder.indexerProvider
    await fundWallet(founder, 180_000)
    const [memberAddress, playerAddress] = await Promise.all([member.getAddress(), player.getAddress()])
    await founder.send({ recipients: [{ address: memberAddress, amount: 25_000 }, { address: playerAddress, amount: 25_000 }] })
    await Promise.all([member, player].map(wallet => waitForIndexedResult('funded test player', async () =>
      (await wallet.getBalance()).available === 25_000 ? true : undefined)))

    let journal: PoolBootstrapJournal | undefined
    const initialNav = 100_001n
    const { descriptor, snapshot } = await bootstrapPool(founder, {
      name: 'Shared Direct regtest', network: 'regtest', operatorUrl: regtest.ark, initialNavSats: String(initialNav),
      minHouseEdgeBps: 100, maxStakeBps: 2000,
      beacon: {
        games: 2, admissionProof: 1, atomicLiquidity: 1, directAdmission: 1, pairedDirect: 1, drand: 'evmnet',
        ...(fast && { fastSettlement: 1 as const }),
        depositFeeBps: 50, withdrawalFeeBps: 75,
      },
    }, { load: async () => journal, save: async saved => { journal = structuredClone(saved) } })
    const [primary, secondary] = pairedDescriptors(descriptor)
    expect(primary.controlAssetId).not.toBe(secondary.controlAssetId)
    expect(primary.shareAssetId).toBe(secondary.shareAssetId)
    const vault0 = createPoolGameVault(keeper, primary), vault2 = createPoolGameVault(keeper, secondary)
    const read0 = () => readPoolGamePosition(vault0, primary, indexer)
    const read2 = () => readPoolGamePosition(vault2, secondary, indexer)
    const headsAt = (txid: string) => Promise.all([
      waitForVaultHead(read0, { txid, vout: 0 }), waitForVaultHead(read2, { txid, vout: 2 }),
    ])
    const [opened0, opened2] = await headsAt(snapshot.outpoint.txid)
    const initialSupply = opened0.state.supply
    expect(opened0.state).toMatchObject({ navSats: 50_000n, phase: 'idle' })
    expect(opened2.state).toMatchObject({ navSats: 50_001n, phase: 'idle', supply: initialSupply })
    const display = {
      getVtxos: jest.fn(indexer.getVtxos.bind(indexer)),
      getVirtualTxs: jest.fn(indexer.getVirtualTxs.bind(indexer)),
    }
    expect(await readPairedPoolSnapshots(keeper, primary, display)).toEqual([poolGameSnapshot(opened0), poolGameSnapshot(opened2)])
    expect(display.getVtxos).toHaveBeenCalledTimes(1)
    expect(display.getVirtualTxs).toHaveBeenCalledTimes(1)
    expect(await readPairedPoolSnapshots(keeper, primary, display)).toEqual([poolGameSnapshot(opened0), poolGameSnapshot(opened2)])
    expect(display.getVtxos).toHaveBeenCalledTimes(2)
    expect(display.getVirtualTxs).toHaveBeenCalledTimes(1)
    const limited = Object.assign(new Error('busy'), { status: 429, retryAfterMs: 2000 })
    display.getVtxos.mockRejectedValueOnce(limited)
    await expect(readPairedPoolSnapshots(keeper, primary, display)).rejects.toBe(limited)
    expect(display.getVtxos).toHaveBeenCalledTimes(3)
    await expect(stageBeaconOrder(player, playerClient, primary, 1_000, 'heads', async () => {}))
      .rejects.toThrow('Paired vaults require Direct wagers')

    const stake = 1_000
    const [first, second] = await Promise.all([
      stageDirectWager(member, memberClient, primary, stake, 'heads', async () => {}),
      stageDirectWager(player, playerClient, secondary, stake, 'tails', async () => {}),
    ])
    await expect(Promise.all([
      relayDirectWager(founder, keeper, primary, directRequest(first)),
      relayDirectWager(founder, keeper, secondary, directRequest(second)),
    ])).resolves.toEqual([first.arkTxid, second.arkTxid])
    const [funded0, funded2] = await Promise.all([
      waitForVaultHead(read0, { txid: first.arkTxid, vout: 0 }),
      waitForVaultHead(read2, { txid: second.arkTxid, vout: 0 }),
    ])
    expect([funded0.state.phase, funded2.state.phase]).toEqual(['funded', 'funded'])
    expect(await readPairedPoolSnapshots(keeper, primary, display)).toEqual([poolGameSnapshot(funded0), poolGameSnapshot(funded2)])
    expect(display.getVtxos).toHaveBeenCalledTimes(4)
    expect(display.getVirtualTxs).toHaveBeenCalledTimes(2)
    expect([funded0.state.supply, funded2.state.supply]).toEqual([initialSupply, initialSupply])
    const pending = await readPoolActivity(keeper, primary, poolGameSnapshot(funded0), { requireCurrent: true })
    expect(pending).toMatchObject({
      lockedStakeSats: '2000', equitySats: String(initialNav), supply: String(initialSupply),
      head: first.arkTxid, siblingHead: second.arkTxid,
    })
    const siblingPending = await readPoolActivity(keeper, secondary, poolGameSnapshot(funded2), { requireCurrent: true })
    expect(siblingPending).toEqual({ ...pending, head: second.arkTxid, siblingHead: first.arkTxid })
    expect(pending.events.map(row => row.kind)).toEqual(['admission', 'admission', 'seed'])
    expect(matchesPoolActivity(pending, { ...pending, equitySats: String(initialNav + 1n) })).toBe(false)

    const deposit = 10_000n
    const depositId = await stageLiquidityOrder(member, memberClient, primary, 'deposit', deposit, 1n, async () => {}, 90)
    const published = jest.fn()
    const settle = async (lane: typeof descriptor, round: number) => {
      await sleep(Math.max(0, timeOfBeaconRound(round, 'evmnet') * 1_000 - Date.now()))
      await waitForIndexedResult('committed evmnet proof', async () => {
        try { return await readArcadeRound(round, { retryNotFound: true }, 'evmnet') }
        catch (error) {
          if (error instanceof EvmnetProofUnavailableError && error.round === round) return
          throw error
        }
      })
      return waitForIndexedResult('settled paired Direct game', async () => {
        const step = await executeBeaconStep(keeper, lane, { expectedRound: round, refundOrders: false,
          ...(fast && { settlementWallet: lane === primary ? founder : player, onFastSettlement: published }) })
        return step.action === 'settled' ? step : undefined
      })
    }
    const submit = jest.spyOn(founder.arkProvider, 'submitTx')
    const finalize = jest.spyOn(founder.arkProvider, 'finalizeTx')
    const settled0 = await settle(primary, first.direct.round)
    if (fast) {
      expect(submit).toHaveBeenCalledTimes(1)
      expect(finalize).not.toHaveBeenCalled()
      expect(published).toHaveBeenCalledWith(settled0.txid, expect.any(Number))
    }
    submit.mockRestore()
    finalize.mockRestore()
    const idle0 = await waitForVaultHead(read0, { txid: settled0.txid!, vout: 0 })
    expect((await executeBeaconStep(keeper, primary, { refundOrders: false })).action).toBe('waiting')
    expect(await recoverLiquidityOutcome(memberClient, primary, depositId)).toBeUndefined()
    // The second vault has only a player's wallet. The missing intake key
    // must fall back locally, before any fast-path network submission.
    const bystander = jest.spyOn(player.arkProvider, 'submitTx')
    const settled2 = await settle(secondary, second.direct.round)
    expect(bystander).not.toHaveBeenCalled()
    bystander.mockRestore()
    expect(published).toHaveBeenCalledTimes(fast ? 1 : 0)
    const idle2 = await waitForVaultHead(read2, { txid: settled2.txid!, vout: 0 })
    const [receipt0] = settled0.receipts ?? [], [receipt2] = settled2.receipts ?? []
    expect(await verifyIndexedBeaconReceipt(memberClient, primary, receipt0!)).toMatchObject({
      orderTxid: first.arkTxid, settlementTxid: settled0.txid,
    })
    expect(await verifyIndexedBeaconReceipt(playerClient, secondary, receipt2!)).toMatchObject({
      orderTxid: second.arkTxid, settlementTxid: settled2.txid,
    })
    const paid = receipt0.payoutSats + receipt2.payoutSats, pnl = 2 * stake - paid
    const settledNav = idle0.state.navSats + idle2.state.navSats
    expect(settledNav).toBe(initialNav + BigInt(pnl))

    const liquidity = (exiting = false) => waitForIndexedResult('paired liquidity fill', async () => {
      const step = await executeBeaconStep(keeper, primary, { refundOrders: false, allowPairedFill: exiting ? withdrawalsOnly : undefined })
      return step.action === 'liquidity' ? step.txid : undefined
    })
    const blocked = await executeBeaconStep(keeper, primary, { refundOrders: false, allowPairedFill: withdrawalsOnly })
    expect(blocked.action).toBe('waiting')
    expect(await recoverLiquidityOutcome(memberClient, primary, depositId)).toBeUndefined()
    const deposited = await liquidity()
    const depositQuote = quoteVaultDeposit(settledNav, initialSupply, deposit, descriptor.beacon.depositFeeBps)
    const [subscribed0, subscribed2] = await headsAt(deposited)
    expect(subscribed0.state.navSats + subscribed2.state.navSats).toBe(depositQuote.nextNavSats)
    expect(subscribed0.state.navSats).toBe(depositQuote.nextNavSats / 2n)
    expect([subscribed0.state.supply, subscribed2.state.supply]).toEqual([depositQuote.nextSupply, depositQuote.nextSupply])
    expect(await waitForIndexedResult('share deposit outcome', () => recoverLiquidityOutcome(memberClient, secondary, depositId)))
      .toMatchObject({ txid: deposited, refunded: false, memberShares: depositQuote.mintedShares })
    const shareCoin = async (owner: Wallet, shares: bigint) => waitForIndexedResult('owned shares', async () =>
      (await owner.getSpendableVtxos({ requireSynced: true })).find(coin =>
        coin.assets?.length === 1 && coin.assets[0].assetId === descriptor.shareAssetId && coin.assets[0].amount === shares))

    const memberShares = await shareCoin(member, depositQuote.mintedShares)
    expect(await readPoolLotCosts(keeper, secondary, poolGameSnapshot(subscribed2), [{
      ...memberShares, shares: depositQuote.mintedShares,
    }])).toEqual([deposit])
    const withdrawQuote = quoteVaultWithdrawal(depositQuote.nextNavSats, depositQuote.nextSupply,
      depositQuote.mintedShares, descriptor.beacon.withdrawalFeeBps)
    const withdrawalId = await stageLiquidityOrder(member, memberClient, secondary, 'withdraw', depositQuote.mintedShares,
      withdrawQuote.payoutSats, async () => {}, 90, memberShares)
    const withdrew = await liquidity(true)
    const [redeemed0, redeemed2] = await headsAt(withdrew)
    expect(redeemed0.state.navSats + redeemed2.state.navSats).toBe(withdrawQuote.nextNavSats)
    expect([redeemed0.state.supply, redeemed2.state.supply]).toEqual([initialSupply, initialSupply])
    expect(await waitForIndexedResult('share withdrawal outcome', () => recoverLiquidityOutcome(memberClient, primary, withdrawalId)))
      .toMatchObject({ txid: withdrew, refunded: false, memberShares: 0n, memberSats: withdrawQuote.payoutSats + BigInt(memberShares.value) })
    const ledger = await readPoolActivity(keeper, primary, poolGameSnapshot(redeemed0), { requireCurrent: true })
    expect(ledger).toMatchObject({
      lockedStakeSats: '0', stakedSats: '2000', paidSats: String(paid), gamePnlSats: String(pnl),
      depositsSats: String(deposit), withdrawalsSats: String(withdrawQuote.payoutSats),
      equitySats: String(withdrawQuote.nextNavSats), supply: String(initialSupply),
      feesSats: String(depositQuote.feeSats + withdrawQuote.feeSats),
    })
    expect(ledger.events.slice(0, 2).map(row => [row.txid, row.kind])).toEqual([
      [withdrew, 'withdrawal'], [deposited, 'deposit'],
    ])
    expect(ledger.events).toHaveLength(7)

    const founderShares = await shareCoin(founder, initialSupply)
    expect(await readPoolLotCosts(keeper, secondary, poolGameSnapshot(redeemed2), [{
      ...founderShares, shares: initialSupply,
    }])).toEqual([initialNav])
    const finalOrderId = await stageLiquidityOrder(founder, keeper, primary, 'withdraw', initialSupply,
      withdrawQuote.nextNavSats, async () => {}, 90, founderShares)
    const closed = await liquidity()
    expect(await waitForIndexedResult('full withdrawal outcome', () => recoverLiquidityOutcome(keeper, primary, finalOrderId)))
      .toMatchObject({ txid: closed, refunded: false, memberShares: 0n, memberSats: withdrawQuote.nextNavSats + BigInt(founderShares.value) })
    expect(await Promise.all([read0(), read2()])).toEqual([undefined, undefined])
    const old = (await indexer.getVtxos({ outpoints: [redeemed0.coin, redeemed2.coin], spendableOnly: false })).vtxos
    expect(old).toHaveLength(2)
    expect(old.every(coin => isVtxoSpent(coin) && coin.arkTxId === closed)).toBe(true)
    const reserves = (await indexer.getVtxos({ outpoints: [{ txid: closed, vout: 0 }], spendableOnly: false })).vtxos
    expect(reserves).toMatchObject([{ value: Number(2n * POOL_RESERVE_SATS), script: descriptor.operatorPayoutPkScript }])
    expect(await readRetiredPoolActivity(keeper, primary)).toMatchObject({
      burnTxid: closed, finalWithdrawalSats: String(withdrawQuote.nextNavSats), equitySats: '0', supply: '0',
      sharesBurned: String(initialSupply), feesSats: ledger.feesSats, gamePnlSats: ledger.gamePnlSats,
    })
  } finally {
    await Promise.allSettled(clients.map(client => client.dispose()))
    await Promise.allSettled(wallets.map(wallet => wallet.dispose()))
  }
}, 180_000)

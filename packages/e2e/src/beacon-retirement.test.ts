import { ArkAddress, arkade, isVtxoSpent, SingleKey, type Wallet } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import {
  BeaconOrderRetries, discoverBeaconOrders, executeBeaconStep, recoverBeaconReceipt, stageBeaconOrder,
} from 'arkade-coinflip/dist/beacon-vault.js'
import { readLiquidityOrder, recoverLiquidityOutcome, stageLiquidityOrder } from 'arkade-coinflip/dist/liquidity-input.js'
import {
  authorizePoolFreshSpend, bootstrapPool, buildPoolRedemption, createPoolGameVault, poolInputPolicy,
  POOL_RESERVE_SATS, readPoolGamePosition, type PoolBootstrapJournal,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { inspectRetiredPool } from 'arkade-coinflip/dist/pool-readiness.js'
import { BeaconService } from 'arkade-coinflip-server'
import { makePoolAdapter } from 'arkade-coinflip-server/dist/pool/adapter.js'
import { createTestWallet, fundWallet, regtest, sleep } from './helpers'
import { waitForIndexedResult, waitForVaultHead } from './test-helpers/await-beacon-index'
import { stagePoolTestInput } from './test-helpers/pool-fresh'

it('returns queued LP deposits and wagers to their owners after a full vault retirement', async () => {
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(regtest.ark).hostname)
  const wallets: Wallet[] = []
  const clients: arkade.Arkade[] = []
  try {
    for (const sats of [150_000, 30_000, 30_000]) {
      const wallet = await createTestWallet(SingleKey.fromRandomBytes())
      wallets.push(wallet)
      expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
      await fundWallet(wallet, sats)
      clients.push(await arkade.Arkade.connect({
        arkade: wallet.arkProvider, indexer: wallet.indexerProvider, identity: wallet.identity, network: wallet.network,
      }))
    }
    const [founder, member, player] = wallets
    const [keeper, memberClient, playerClient] = clients
    const indexer = founder.indexerProvider
    let journal: PoolBootstrapJournal | undefined
    const { descriptor, snapshot } = await bootstrapPool(founder, {
      name: 'Retired atomic vault regtest', network: 'regtest', operatorUrl: regtest.ark, initialNavSats: '100000',
      minHouseEdgeBps: 100, maxStakeBps: 2000, operatorFeeBps: 0,
      beacon: { games: 2, admissionProof: 1, atomicLiquidity: 1, depositFeeBps: 50, withdrawalFeeBps: 75 },
    }, { load: async () => journal, save: async saved => { journal = structuredClone(saved) } })
    const vault = createPoolGameVault(keeper, descriptor)
    const position = () => readPoolGamePosition(vault, descriptor, indexer)
    const idle = await waitForVaultHead(position, snapshot.outpoint)
    const shareCoin = await waitForIndexedResult('founder shares', async () =>
      (await founder.getSpendableVtxos({ requireSynced: true })).find(coin =>
        coin.assets?.length === 1 && coin.assets[0].assetId === descriptor.shareAssetId && coin.assets[0].amount === idle.state.supply))
    const staged = await stagePoolTestInput(keeper, descriptor, shareCoin, {
      validUntil: Math.floor(Date.now() / 1000) + 120,
      minTTL: poolInputPolicy(keeper).minTTL,
    })
    const redemption = buildPoolRedemption(vault, descriptor, idle, staged.coin, idle.state.supply, idle.state.navSats, staged.authorization)
    const closing = await authorizePoolFreshSpend(founder.identity, await redemption.builder.build(), staged.authorization)

    const [memberBefore, playerBefore] = await Promise.all([spendableSats(member), spendableSats(player)])
    const depositSats = 10_000n
    const stakeSats = 1_000
    const validFor = 30
    const [depositId, ticketId] = await Promise.all([
      stageLiquidityOrder(member, memberClient, descriptor, 'deposit', depositSats, 1n, async () => {}, validFor),
      stageBeaconOrder(player, playerClient, descriptor, stakeSats, 'heads', async () => {}, validFor),
    ])
    const [deposit, ticket] = await Promise.all([
      waitForIndexedResult('queued LP deposit', () => readLiquidityOrder(keeper, descriptor, depositId)),
      waitForIndexedResult('queued wager', async () => (await discoverBeaconOrders(keeper, descriptor)).find(order => order.coin.txid === ticketId)),
    ])
    expect(BigInt(deposit.coin.value)).toBe(depositSats + POOL_RESERVE_SATS)
    expect(ticket.coin.value).toBe(stakeSats)

    const submitted = await founder.arkProvider.submitTx(base64.encode(closing.arkTx.toPSBT()),
      closing.checkpoints.map(checkpoint => base64.encode(checkpoint.toPSBT())))
    const burn = closing.arkTx.id
    expect(submitted.arkTxid).toBe(burn)
    await founder.arkProvider.finalizeTx(burn, submitted.signedCheckpointTxs)
    const original = await waitForIndexedResult('final vault spend', async () => {
      const coin = await indexedVtxo(founder, idle.coin.txid, idle.coin.vout)
      return coin && isVtxoSpent(coin) && coin.arkTxId === burn ? coin : undefined
    })
    expect(original.arkTxId).toBe(burn)
    expect(await position()).toBeUndefined()
    const retired = await inspectRetiredPool(keeper, descriptor)
    expect(retired).toMatchObject({
      burnTxid: burn, lastIdleTxid: idle.coin.txid, sharesBurned: idle.state.supply.toString(),
      finalWithdrawalSats: '100000', withdrawalsSats: '100000', supply: '0', equitySats: '0',
      depositsSats: '0', stakedSats: '0', lockedStakeSats: '0', feesSats: '0',
    })
    const closingPayout = await waitForIndexedResult('retiring LP payout', () => indexedVtxo(founder, burn, 0))
    expect(closingPayout).toMatchObject({ value: Number(idle.state.navSats) + shareCoin.value, script: shareCoin.script })
    expect(closingPayout.assets ?? []).toEqual([])

    const retries = new BeaconOrderRetries()
    const cleanup = () => executeBeaconStep(keeper, descriptor, { retries })
    expect(Math.floor(Date.now() / 1000)).toBeLessThan(Math.min(ticket.expires, deposit.order.expires))
    expect((await cleanup()).action).toBe('waiting')
    const wait = (Math.max(ticket.expires, deposit.order.expires) + 1) * 1000 - Date.now()
    if (wait > 0) await sleep(wait)
    // Exercise the real service clock with the player source held in the index.
    // The LP can recover before that lookup finishes and the player needs no second scan.
    const service = new BeaconService(founder, {
      bootstrap: async () => ({ status: 'ready', descriptor_json: JSON.stringify(descriptor), request_json: '{}', journal_json: null, error: null }),
      activeRenewal: async () => undefined,
    }, makePoolAdapter(founder), {
      receipt: async () => undefined, recent: async () => [], save: async () => {},
    }, async () => {})
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const fetchSources = indexer.getVirtualTxs.bind(indexer)
    let heldReads = 0
    const held = jest.spyOn(indexer, 'getVirtualTxs').mockImplementation(async (ids, opts) => {
      if (ids.includes(ticketId)) {
        heldReads++
        await blocked
      }
      return fetchSources(ids, opts)
    })
    const refunded = (id: string) => waitForIndexedResult('refund for ' + id, async () =>
      (await indexedVtxo(founder, id, 0))?.arkTxId || undefined)
    try {
      service.start()
      const depositRefund = await refunded(depositId)
      expect(heldReads).toBe(1)
      const pendingTicket = await indexedVtxo(founder, ticketId, 0)
      if (!pendingTicket) throw new Error('Pending ticket is missing from the index')
      expect(isVtxoSpent(pendingTicket)).toBe(false)
      await expectRefund(member, depositId, depositRefund, deposit.coin.value)
      expect(await recoverLiquidityOutcome(memberClient, descriptor, depositId)).toMatchObject({
        txid: depositRefund, refunded: true, memberSats: BigInt(deposit.coin.value), memberShares: 0n,
      })
      release()
      const wagerRefund = await refunded(ticketId)
      expect(wagerRefund).not.toBe(depositRefund)
      expect(heldReads).toBe(1)
      await expectRefund(player, ticketId, wagerRefund, stakeSats)
      expect(await recoverBeaconReceipt(playerClient, descriptor, ticketId)).toBe('refunded')
    } finally {
      release()
      await service.shutdown()
      held.mockRestore()
    }
    await waitForIndexedResult('wallet balances restored', async () => {
      const [memberAfter, playerAfter] = await Promise.all([spendableSats(member), spendableSats(player)])
      return memberAfter === memberBefore && playerAfter === playerBefore ? true : undefined
    })
    expect((await cleanup()).action).toBe('waiting')
    expect(await position()).toBeUndefined()
    expect(await inspectRetiredPool(keeper, descriptor)).toEqual(retired)
  } finally {
    for (const client of clients) client.dispose()
    for (const wallet of wallets) await wallet.dispose()
  }
})

async function indexedVtxo(wallet: Wallet, txid: string, vout: number) {
  const { vtxos } = await wallet.indexerProvider.getVtxos({ outpoints: [{ txid, vout }], spendableOnly: false })
  return vtxos.find(coin => coin.txid === txid && coin.vout === vout)
}

async function spendableSats(wallet: Wallet) {
  return (await wallet.getSpendableVtxos({ requireSynced: true, withRecoverable: false, genericallySpendableOnly: true }))
    .reduce((sum, coin) => sum + coin.value, 0)
}

async function expectRefund(wallet: Wallet, requestId: string, txid: string, value: number) {
  const request = await waitForIndexedResult('spent queued request', async () => {
    const coin = await indexedVtxo(wallet, requestId, 0)
    return coin && isVtxoSpent(coin) && coin.arkTxId === txid ? coin : undefined
  })
  expect(request.arkTxId).toBe(txid)
  const payout = await waitForIndexedResult('refund output', () => indexedVtxo(wallet, txid, 0))
  expect(payout).toMatchObject({ value, script: hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript) })
  expect(payout.assets ?? []).toEqual([])
}

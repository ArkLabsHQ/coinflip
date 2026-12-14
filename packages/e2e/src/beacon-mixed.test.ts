import { arkade, asset, isVtxoSpent, SingleKey, UnknownPacket, type Wallet } from '@arkade-os/sdk'
import Database from 'better-sqlite3'
import { KeeperFinalizer } from 'arkade-coinflip-server/dist/beacon/finalizer.js'
import { POOL_SCHEMA, PoolService, SQLitePoolRepository } from 'arkade-coinflip-server'
import { makePoolAdapter } from 'arkade-coinflip-server/dist/pool/adapter.js'
import { finalizations, sqlite } from './test-helpers/keeper-store'
import { hex } from '@scure/base'
import * as liquidity from 'arkade-coinflip/dist/liquidity-input.js'
import { encodeBeaconBatch } from '@arkade-os/spellbook/beacon-order'
import { quoteVaultDeposit, quoteVaultWithdrawal } from 'arkade-coinflip'
import { QUICKNET } from 'arkade-coinflip/dist/beacon'
import { verifyTableReceipt } from 'arkade-coinflip/dist/beacon-receipt'
import {
  BeaconOrderRetries, beaconOrderContract, buildBeaconAdmission, discoverBeaconOrders, executeBeaconStep, refundNextBeaconOrder, recoverBeaconReceipt, recoverCheckedAdmission, stageBeaconOrder,
  futureBeaconRound, timeOfBeaconRound, verifyFlipReceipt,
} from 'arkade-coinflip/dist/beacon-vault'
import {
  liquidityOrderContract, readLiquidityOrder, recoverLiquidityOutcome, refundLiquidityOrder, stageLiquidityOrder,
} from 'arkade-coinflip/dist/liquidity-input.js'
import { readPoolActivity } from 'arkade-coinflip/dist/pool-activity'
import {
  bootstrapPool, createPoolGameVault, poolGameSnapshot, poolStatePackets, readPoolGamePosition,
  type PoolBootstrapJournal, type PoolRenewalReceipt,
} from 'arkade-coinflip/dist/pool-game-vault'
import { waitForIndexedResult, waitForVaultHead } from './test-helpers/await-beacon-index'
import { poolBatchFinalizationId } from 'arkade-coinflip/dist/pool-batch-replay'
import { delayRegistrationThroughBatchStart } from './delayed-registration'
import { createTestWallet, fundWallet, regtest, sleep } from './helpers'

const ownerScript = (payout: Uint8Array) => '5120' + hex.encode(payout)

it.each([
  { scheme: 'Quicknet', drand: undefined },
  { scheme: 'drand evmnet', drand: 'evmnet' },
] as const)('commits $scheme deposits and withdrawals with wagers, refunds expired requests and settles through renewal', async ({ drand }) => {
  const alternate = drand === 'evmnet' ? undefined : 'evmnet'
  const freshRound = () => futureBeaconRound(Math.floor(Date.now() / 1000), 6, drand)
  const url = regtest.ark
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(url).hostname)
  const db = new Database(':memory:')
  const store = finalizations(db)
  const wallets: Wallet[] = []
  const clients: arkade.Arkade[] = []
  try {
    for (const sats of [200_000, 65_000, 80_000]) {
      const wallet = await createTestWallet(SingleKey.fromRandomBytes())
      wallets.push(wallet)
      expect((await wallet.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
      await fundWallet(wallet, sats)
      const provider = wallets.length === 1
        ? new KeeperFinalizer(wallet.arkProvider, wallet.indexerProvider, store).provider : wallet.arkProvider
      clients.push(await arkade.Arkade.connect({ arkade: provider, indexer: wallet.indexerProvider, network: wallet.network }))
    }
    const [founder, member, player] = wallets
    const [keeper, memberClient, playerClient] = clients
    const indexer = founder.indexerProvider
    let journal: PoolBootstrapJournal | undefined
    const { descriptor, snapshot } = await bootstrapPool(founder, {
      name: 'Atomic liquidity regtest', network: 'regtest', operatorUrl: url, initialNavSats: '100000',
      operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000,
      beacon: { games: 2, admissionProof: 1, atomicLiquidity: 1, depositFeeBps: 50, withdrawalFeeBps: 75, ...(drand && { drand }) },
    }, { load: async () => journal, save: async j => { journal = structuredClone(j) } })
    expect(descriptor.beacon.atomicLiquidity).toBe(1)
    expect(descriptor.beacon.drand).toBe(drand)
    const vault = createPoolGameVault(keeper, descriptor)
    const request = liquidityOrderContract(keeper, descriptor)
    const ticket = beaconOrderContract(keeper, descriptor)
    const head = (expected: { txid: string; vout: number }) =>
      waitForVaultHead(() => readPoolGamePosition(vault, descriptor, indexer), expected)
    const vtxo = (txid: string, vout: number) => waitForIndexedResult('output ' + txid + ':' + vout, async () => {
      const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid, vout }], spendableOnly: false })
      return vtxos.find(c => c.txid === txid && c.vout === vout)
    })
    const order = (txid: string) => waitForIndexedResult('wager ' + txid,
      async () => (await discoverBeaconOrders(keeper, descriptor)).find(o => o.coin.txid === txid))
    const intent = (txid: string) => waitForIndexedResult('liquidity order ' + txid,
      () => readLiquidityOrder(keeper, descriptor, txid))

    const idle = await head(snapshot.outpoint)
    const depositSats = 10_000n
    const quote = quoteVaultDeposit(idle.state.navSats, idle.state.supply, depositSats, descriptor.beacon.depositFeeBps)
    expect(quote).toEqual({ feeSats: 50n, mintedShares: 9_950_000_000n, nextNavSats: 110_000n, nextSupply: 109_950_000_000n })
    const badId = await stageLiquidityOrder(member, memberClient, descriptor, 'deposit', depositSats,
      quote.mintedShares + 1n, async () => {}, 15)
    const depositId = await stageLiquidityOrder(member, memberClient, descriptor, 'deposit', depositSats,
      quote.mintedShares, async () => {})
    const firstWager = await stageBeaconOrder(player, playerClient, descriptor, 1_000, 'heads', async () => {}, 120)
    const secondWager = await stageBeaconOrder(player, playerClient, descriptor, 750, 'tails', async () => {}, 120)
    const [deposit, bad, first, second] = await Promise.all([intent(depositId), intent(badId), order(firstWager), order(secondWager)])
    const wagers = [first, second]
    const stakes = 1_750n
    expect(bad.order.minimum).toBe(quote.mintedShares + 1n)
    expect(() => buildBeaconAdmission(keeper, descriptor, idle, wagers, freshRound(), bad)).toThrow(/minimum|slippage/i)
    expect(isVtxoSpent(await vtxo(firstWager, 0))).toBe(false)
    expect(isVtxoSpent(await vtxo(badId, 0))).toBe(false)
    expect(await refundLiquidityOrder(keeper, descriptor, badId)).toBeUndefined()

    const round = freshRound()
    const wrongPayee = vault.functions.admit({ arkadeScript: [round] }).from(idle.coin)
    for (const wager of wagers) wrongPayee.from(wager.coin, ticket.unlock.fill())
    wrongPayee.from(deposit.coin, request.unlock.fill())
    const roundPacket = Buffer.alloc(4)
    roundPacket.writeUInt32LE(round)
    const control = asset.AssetGroup.create(asset.AssetId.fromString(descriptor.controlAssetId), null,
      [asset.AssetInput.create(0, 1n)], [asset.AssetOutput.create(0, 1n)], [])
    const shares = asset.AssetGroup.create(asset.AssetId.fromString(descriptor.shareAssetId), null,
      [], [asset.AssetOutput.create(1, quote.mintedShares)], [])
    const memberChange = BigInt(deposit.coin.value) - depositSats
    expect(ownerScript(first.ticket.slice(0, 32))).not.toBe(ownerScript(deposit.order.payout))
    wrongPayee.to(vault.pkScript, quote.nextNavSats + 330n + stakes)
      .to(hex.decode(ownerScript(first.ticket.slice(0, 32))), memberChange)
      .withPacket(new UnknownPacket(36, encodeBeaconBatch(wagers.map(o => o.ticket), 6)))
      .withPacket(new UnknownPacket(37, roundPacket))
      .withPacket(asset.Packet.create([control, shares]))
    for (const packet of poolStatePackets({ phase: 'funded', supply: quote.nextSupply })) wrongPayee.withPacket(packet)
    await expect(wrongPayee.send()).rejects.toThrow(/failed to execute arkade script/i)
    expect((await head(idle.coin)).state).toEqual(idle.state)
    expect(isVtxoSpent(await vtxo(depositId, 0))).toBe(false)

    const retries = new BeaconOrderRetries()
    const onAdmissionProof = jest.fn()
    if (drand === undefined) {
      const signatureCheck = '4c6113' + QUICKNET.publicKey + '7b58d7d9a87b7b7b7ccc'
      const script = hex.encode(vault.unlock.admit({ arkadeScript: [round] }).fn.arkadeScript!)
      const start = script.indexOf(signatureCheck)
      expect(start).toBeGreaterThanOrEqual(0)
      const offset = (start + signatureCheck.length) / 2 - 1
      const refusal = new Error('INVALID_ARK_PSBT (1): input 0: failed to execute arkade script: script=1 opcode=OP_CHECKSIGFROMSTACK position=' +
        offset + ': unsupported pubkey scheme')
      const reject = jest.spyOn(founder.arkProvider, 'submitTx').mockRejectedValueOnce(refusal)
      try {
        await expect(executeBeaconStep(keeper, descriptor, { retries, onAdmissionProof, refundOrders: false })).rejects.toThrow(refusal)
      } finally { reject.mockRestore() }
      expect(onAdmissionProof.mock.calls).toEqual([['rejected']])
      expect((await head(idle.coin)).state).toEqual(idle.state)
      expect(isVtxoSpent(await vtxo(depositId, 0))).toBe(false)
    }
    // A provider can reject an entire page when one of the source rows is unavailable.
    // The healthy deposit still participates in this real mixed admission.
    const sources = keeper.indexer!.getVirtualTxs.bind(keeper.indexer!)
    const unreadable = (...missing: string[]) => jest.spyOn(keeper.indexer!, 'getVirtualTxs').mockImplementation((ids, opts) => {
      if (missing.some(id => ids.includes(id))) return Promise.reject(new Error('Source temporarily unavailable'))
      return sources(ids, opts)
    })
    // Lose the first finalize request. A new process must finish all four
    // inputs together using only the journal and the accepted input lineage.
    const recovered = new KeeperFinalizer(founder.arkProvider, indexer, store)
    const interrupted = jest.spyOn(founder.arkProvider, 'finalizeTx').mockImplementationOnce(async id => {
      const row = (await store.page(0, 8)).find(r => r.intent.txid === id)
      expect(row?.intent.signed?.length).toBe(4)
      await waitForIndexedResult('accepted mixed inputs', async () => {
        const { vtxos } = await indexer.getVtxos({ outpoints: [idle.coin, first.coin, second.coin, deposit.coin]
          .map(({ txid, vout }) => ({ txid, vout })), spendableOnly: false })
        return vtxos.length === 4 && vtxos.every(coin => coin.arkTxId === id) ? true : undefined
      })
      await recovered.recover()
      expect(interrupted.mock.calls.map(args => args[0])).toEqual([id, id])
    })
    const blockedDeposit = unreadable(badId)
    const admitted = await executeBeaconStep(keeper, descriptor, { retries, onAdmissionProof })
      .finally(() => { blockedDeposit.mockRestore(); interrupted.mockRestore() })
    expect(onAdmissionProof.mock.calls).toEqual(drand === undefined ? [['rejected'], ['accepted']] : [['accepted']])
    expect(admitted.action).toBe('admitted')
    const admission = { txid: admitted.txid! }
    const funded = await head({ txid: admission.txid, vout: 0 })
    await recovered.recover()
    expect((await store.page(0, 8)).some(row => row.intent.txid === admission.txid)).toBe(false)
    expect(funded.state).toMatchObject({ phase: 'funded', navSats: quote.nextNavSats, supply: quote.nextSupply })
    expect(BigInt(funded.coin.value)).toBe(quote.nextNavSats + 330n + stakes)
    const pending = await readPoolActivity(keeper, descriptor, poolGameSnapshot(funded), { requireCurrent: true })
    expect(pending).toMatchObject({ depositsSats: '10000', feesSats: '50', lockedStakeSats: '1750', gamePnlSats: '0' })
    const lpOutput = await vtxo(admission.txid, 1)
    expect(lpOutput.script).toBe(ownerScript(deposit.order.payout))
    expect(BigInt(lpOutput.value)).toBe(memberChange)
    expect(lpOutput.assets).toEqual([{ assetId: descriptor.shareAssetId, amount: quote.mintedShares }])
    await expect(async () => buildBeaconAdmission(keeper, descriptor, idle, wagers, freshRound(), deposit).send()).rejects.toThrow()
    const refundAt = (bad.order.expires + 1) * 1000
    if (refundAt > Date.now()) await sleep(refundAt - Date.now())
    const refund = await refundNextBeaconOrder(keeper, descriptor, retries)
    expect(refund.action).toBe('refunded')
    const refundTxid = refund.txid
    expect(refundTxid).toBeDefined()
    if (!refundTxid) throw new Error('Missing expired liquidity refund')
    expect(await vtxo(refundTxid, 0)).toMatchObject({ value: bad.coin.value, script: ownerScript(bad.order.payout) })
    expect((await head(funded.coin)).state).toEqual(funded.state)
    expect(await recoverLiquidityOutcome(keeper, descriptor, badId)).toMatchObject({ txid: refundTxid, refunded: true })
    expect(await recoverLiquidityOutcome(keeper, descriptor, depositId)).toMatchObject({
      txid: admission.txid, refunded: false, memberSats: memberChange, memberShares: quote.mintedShares,
    })

    let active = funded
    if (process.env.BEACON_TEST_RENEWAL === '1') {
      db.exec(POOL_SCHEMA)
      const repo = new SQLitePoolRepository(sqlite(db))
      await repo.beginBootstrap({ beacon: descriptor.beacon })
      await repo.finishBootstrap(descriptor)
      const adapter = makePoolAdapter(founder)
      const read = adapter.read
      // Advance only the supervisor's scheduling threshold. Both head reads and the spend use the actual vault.
      adapter.read = async policy => {
        const state = await read(policy)
        return state && { ...state, requiredLifetimeSeconds: 7200 }
      }
      const find = adapter.findRenewalSponsor
      let release!: () => void
      const stalled = new Promise<void>(resolve => { release = resolve })
      const discovery = jest.spyOn(adapter, 'findRenewalSponsor').mockImplementationOnce(async signal => {
        const coin = await find(signal)
        await stalled
        return coin
      })
      const reserve = jest.spyOn(adapter, 'reserveRenewalSponsor')
      const perform = adapter.renew.bind(adapter)
      const renew = jest.spyOn(adapter, 'renew')
      const supervisor = new PoolService(repo, adapter)
      let registration: ReturnType<typeof delayRegistrationThroughBatchStart> | undefined
      try {
        await expect(supervisor.maintain(async () => true)).rejects.toThrow(/deadline/)
        expect(await repo.activeRenewal()).toBeUndefined()
        expect(reserve).not.toHaveBeenCalled()
        expect(renew).not.toHaveBeenCalled()
        expect((await head(funded.coin)).state).toEqual(funded.state)
        registration = delayRegistrationThroughBatchStart(founder.arkProvider, 'Vault registration reply delayed')
        const { signal: timedOut } = registration
        renew.mockImplementationOnce((policy, persistence, sponsor, signal, reservation) =>
          perform(policy, persistence, sponsor, AbortSignal.any([signal!, timedOut]), reservation))
        await expect(supervisor.maintain(async () => true)).rejects.toThrow('Vault registration reply delayed')
        const unknown = await repo.activeRenewal()
        expect(unknown?.status).toBe('unknown')
        expect(JSON.parse(unknown!.renewal_journal_json!).registrationAttempted).toBe(true)
        expect(JSON.parse(unknown!.renewal_journal_json!).intentId).toBeUndefined()
        await expect(supervisor.maintain(async () => true)).rejects.toThrow('registration result is unknown')
        const acceptedId = await registration.deliverAfterBatchStart()
        expect(JSON.parse((await repo.activeRenewal())!.renewal_journal_json!).intentId).toBeUndefined()
        // Keep one physical scan in flight beyond its deadline. Do not
        // deliver it until the second scan has verified the real successor.
        const index = founder.indexerProvider, getCoins = index.getVtxos.bind(index)
        const delayedRead = jest.spyOn(index, 'getVtxos')
        let deliverRead!: () => void
        const lag = new Promise<void>(resolve => { deliverRead = resolve })
        renew.mockImplementationOnce((policy, persistence, sponsor, signal, reservation) =>
          perform(policy, { ...persistence, save: async value => {
            if (value.commitmentTxid && value.status !== 'confirmed') {
              const preCommit = (await repo.activeRenewal())!
              const original = JSON.parse(preCommit.renewal_journal_json!)
              expect(original.commitmentTxid).toBeUndefined()
              expect(poolBatchFinalizationId(JSON.parse(preCommit.renewal_replay_json!), acceptedId)).toBe(value.commitmentTxid)
              expect(await repo.abandonMaintenance(preCommit.operation_id, 'stale expiry before commitment save', original)).toBe(false)
            }
            await persistence.save(value)
            if (value.commitmentTxid && value.status !== 'confirmed') {
              delayedRead.mockImplementationOnce(async options => {
                const result = await getCoins(options)
                await lag
                return result
              })
            }
          } }, sponsor, signal, reservation))
        try {
          await expect(supervisor.maintain(async () => true)).rejects.toThrow(/deadline/)
          const pending = await repo.activeRenewal()
          expect(pending?.status).toBe('unknown')
          const saved = JSON.parse(pending!.renewal_journal_json!)
          expect(saved.commitmentTxid).toBeTruthy()
          expect(saved.intentId).toBe(acceptedId)
          expect(await repo.abandonMaintenance(pending!.operation_id, 'stale expiry')).toBe(false)
          await supervisor.maintain(async () => true)
          const completed = await repo.operation(pending!.operation_id)
          expect(completed?.status).toBe('confirmed')
          expect(JSON.parse(completed!.renewal_journal_json!).commitmentTxid).toBe(saved.commitmentTxid)
        } finally {
          deliverRead()
          await Promise.all(delayedRead.mock.results.map(call => call.value))
          delayedRead.mockRestore()
        }
        expect(registration.submitted).toHaveBeenCalledTimes(1)
        expect(registration.subscription).toHaveBeenCalledTimes(1)
      } finally {
        registration?.close()
        release()
      }
      await Promise.all(discovery.mock.results.map(call => call.value))
      expect(discovery).toHaveBeenCalledTimes(2)
      expect(reserve).toHaveBeenCalledTimes(1)
      expect(renew).toHaveBeenCalledTimes(4)
      expect(await repo.activeRenewal()).toBeUndefined()
      const rows = db.prepare('SELECT status,renewal_receipt_json FROM arcade_renewals ORDER BY rowid').all() as
        { status: string; renewal_receipt_json: string | null }[]
      expect(rows.map(row => row.status)).toEqual(['rejected', 'confirmed'])
      const renewed = JSON.parse(rows[1].renewal_receipt_json!) as PoolRenewalReceipt
      expect(renewed.nextHead.txid).not.toBe(funded.coin.txid)
      active = await head(renewed.nextHead)
      expect(active.state).toEqual(funded.state)
      expect(active.coin.value).toBe(funded.coin.value)
    }

    const settle = async (position: typeof funded, tickets: string[]) => {
      const round = position.state.batch!.round
      const wait = timeOfBeaconRound(round, drand) * 1000 + 1_000 - Date.now()
      if (wait > 0) await sleep(wait)
      const result = await executeBeaconStep(keeper, descriptor, { expectedRound: round })
      expect(result.action).toBe('settled')
      expect(result.receipts?.map(r => r.orderTxid).sort()).toEqual([...tickets].sort())
      for (const receipt of result.receipts!) {
        expect(receipt.drand).toBe(drand)
        expect(verifyTableReceipt(receipt, descriptor.minHouseEdgeBps, drand)).toBe(true)
        expect(verifyTableReceipt(receipt, descriptor.minHouseEdgeBps, alternate)).toBe(false)
        expect(verifyFlipReceipt({ ...receipt, drand: alternate })).toBe(false)
        const indexed = await waitForIndexedResult('mixed admission receipt', () => recoverBeaconReceipt(playerClient, descriptor, receipt.orderTxid))
        expect(indexed).toEqual(receipt)
      }
      const next = await head({ txid: result.txid!, vout: 0 })
      const paid = result.receipts!.reduce((sum, r) => sum + BigInt(r.payoutSats), 0n)
      const staked = result.receipts!.reduce((sum, r) => sum + BigInt(r.stakeSats), 0n)
      expect(next.state).toMatchObject({
        phase: 'idle', navSats: position.state.navSats + staked - paid, supply: position.state.supply,
      })
      return next
    }
    const afterDeposit = await settle(active, [firstWager, secondWager])
    const admittedAt = poolGameSnapshot(funded).admittedAt
    if (!admittedAt) throw new Error('Missing indexed admission time')
    const checked = await recoverCheckedAdmission(playerClient, descriptor, poolGameSnapshot(afterDeposit), admittedAt * 1000 - 1)
    expect(checked?.map(r => r.orderTxid).sort()).toEqual([firstWager, secondWager].sort())
    const burn = 4_000_000_000n
    const redemption = quoteVaultWithdrawal(afterDeposit.state.navSats, afterDeposit.state.supply,
      burn, descriptor.beacon.withdrawalFeeBps)
    expect(redemption.feeSats).toBeGreaterThan(0n)
    const withdrawalId = await stageLiquidityOrder(member, memberClient, descriptor, 'withdraw', burn,
      redemption.payoutSats, async () => {}, 120, { txid: admission.txid, vout: 1 })
    const withdrawal = await intent(withdrawalId)
    await sleep(Math.max(0, Math.floor(withdrawal.coin.createdAt.getTime() / 1000) * 1000 + 1001 - Date.now()))
    // Saturate the current cap. Each wager fits after redemption, but the pair does not.
    const half = Number(afterDeposit.state.navSats / 10n)
    expect(2 * half).toBeGreaterThan(Number(redemption.nextNavSats / 5n))
    expect(half).toBeLessThanOrEqual(Number(redemption.nextNavSats / 5n))
    const a = await stageBeaconOrder(player, playerClient, descriptor, half, 'heads', async () => {}, 120)
    const b = await stageBeaconOrder(player, playerClient, descriptor, half, 'tails', async () => {}, 120)
    const pair = await Promise.all([vtxo(a, 0), vtxo(b, 0)])
    for (const wager of pair) {
      expect(wager.createdAt.getTime()).toBeGreaterThan(withdrawal.coin.createdAt.getTime())
    }
    const sorted = (await discoverBeaconOrders(keeper, descriptor)).map(item => item.coin.txid)
    expect(sorted.slice().sort()).toEqual([a, b].sort())
    const [firstFit, deferred] = sorted
    const next = { txid: (await executeBeaconStep(keeper, descriptor, { retries })).txid! }
    const withdrawalHead = await head({ txid: next.txid, vout: 0 })
    expect(withdrawalHead.state).toMatchObject({
      phase: 'funded', navSats: redemption.nextNavSats, supply: redemption.nextSupply,
    })
    expect(BigInt(withdrawalHead.coin.value)).toBe(redemption.nextNavSats + 330n + BigInt(half))
    expect((await vtxo(firstFit, 0)).arkTxId).toBe(next.txid)
    expect(isVtxoSpent(await vtxo(deferred, 0))).toBe(false)
    const paid = await vtxo(next.txid, 1)
    expect(paid.script).toBe(ownerScript(withdrawal.order.payout))
    expect(BigInt(paid.value)).toBe(BigInt(withdrawal.coin.value) + redemption.payoutSats)
    expect(paid.assets).toEqual([{ assetId: descriptor.shareAssetId, amount: quote.mintedShares - burn }])
    await settle(withdrawalHead, [firstFit])
    const followup = await executeBeaconStep(keeper, descriptor, { retries })
    expect(followup.action).toBe('admitted')
    const deferredHead = await head({ txid: followup.txid!, vout: 0 })
    expect(deferredHead.state.supply).toBe(redemption.nextSupply)
    const final = await settle(deferredHead, [deferred])
    const history = await readPoolActivity(keeper, descriptor, poolGameSnapshot(final), { requireCurrent: true })
    const netGames = final.state.navSats - idle.state.navSats - depositSats + redemption.payoutSats
    expect(history).toMatchObject({
      depositsSats: '10000', withdrawalsSats: String(redemption.payoutSats), feesSats: String(quote.feeSats + redemption.feeSats),
      stakedSats: String(1750 + 2 * half), lockedStakeSats: '0', gamePnlSats: String(netGames),
    })
    const single = await stageLiquidityOrder(member, memberClient, descriptor, 'deposit', 2_500n, 1n, async () => {})
    await intent(single)
    // A held wager read must not hold an unrelated LP fill. Resume the
    // same discovery on the new head without losing the player's order.
    const singlePlayer = await stageBeaconOrder(player, playerClient, descriptor, 500, 'heads', async () => {})
    await order(singlePlayer)
    let unblock!: () => void, heldReads = 0
    const blocked = new Promise<void>(resolve => { unblock = resolve })
    const held = jest.spyOn(keeper.indexer!, 'getVirtualTxs').mockImplementation(async (ids, opts) => {
      if (ids.includes(singlePlayer)) {
        heldReads++
        await blocked
      }
      return sources(ids, opts)
    })
    let applied: Awaited<ReturnType<typeof executeBeaconStep>>
    try {
      applied = await executeBeaconStep(keeper, descriptor, { retries })
      expect(heldReads).toBe(1)
      expect(applied.action).toBe('liquidity')
      expect(isVtxoSpent(await vtxo(singlePlayer, 0))).toBe(false)
    } finally {
      unblock()
      held.mockRestore()
    }
    const lpOnly = await head({ txid: applied.txid!, vout: 0 })
    expect(lpOnly.state.phase).toBe('idle')
    expect(await recoverLiquidityOutcome(keeper, descriptor, single)).toMatchObject({ txid: applied.txid, refunded: false })
    expect(lpOnly.state.navSats).toBe(final.state.navSats + 2_500n)

    // Only the LP input fails. The next tick must still admit the player on the same head.
    const queued = await stageLiquidityOrder(member, memberClient, descriptor, 'withdraw', 500_000_000n,
      1n, async () => {}, 8, { txid: next.txid, vout: 1 })
    const pendingWithdrawal = await intent(queued)
    const error = new Error('INVALID_ARK_PSBT (1): input 2: failed to execute arkade script: rejected LP')
    const rejectLP = jest.spyOn(founder.arkProvider, 'submitTx').mockRejectedValueOnce(error)
    try {
      await expect(executeBeaconStep(keeper, descriptor, { retries })).rejects.toThrow(error)
    } finally { rejectLP.mockRestore() }
    expect(retries.ready('admit', queued)).toBe(false)
    expect(retries.ready('admit', singlePlayer)).toBe(true)
    const accepted = await executeBeaconStep(keeper, descriptor, { retries })
    expect(accepted.action).toBe('admitted')
    const wagerOnly = await head({ txid: accepted.txid!, vout: 0 })
    expect(wagerOnly.state.supply).toBe(lpOnly.state.supply)
    expect(wagerOnly.state.navSats).toBe(lpOnly.state.navSats)
    const lastIdle = await settle(wagerOnly, [singlePlayer])
    const backlog = []
    for (const side of ['heads', 'tails', 'heads'] as const) {
      backlog.push(await stageBeaconOrder(player, playerClient, descriptor, 500, side, async () => {}, 4))
    }
    const tickets = await Promise.all(backlog.map(order))
    const until = (Math.max(pendingWithdrawal.order.expires, ...tickets.map(item => item.expires)) + 1) * 1000 - Date.now()
    if (until > 0) await sleep(until)
    const cleanup = () => executeBeaconStep(keeper, descriptor, { retries, recoveryOnly: true })
    let release!: () => void
    const slow = new Promise<void>(resolve => { release = resolve })
    const scan = jest.spyOn(liquidity, 'discoverLiquidityOrders').mockImplementationOnce(async () => {
      await slow
      return [pendingWithdrawal]
    })
    const ordered = (await discoverBeaconOrders(keeper, descriptor)).map(item => item.coin.txid)
    expect(ordered.slice().sort()).toEqual(backlog.slice().sort())
    // Both halves of this page fail. Only the middle request is readable.
    const blockedTicket = unreadable(ordered[0], ordered[2])
    const firstReturn = await cleanup().finally(() => {
      blockedTicket.mockRestore()
      release()
    })
    expect(firstReturn.action).toBe('refunded')
    expect((await vtxo(firstReturn.txid!, 0)).value).toBe(500)
    for (const id of [ordered[0], ordered[2]]) expect(isVtxoSpent(await vtxo(id, 0))).toBe(false)
    expect((await vtxo(ordered[1], 0)).arkTxId).toBe(firstReturn.txid)
    expect(scan).toHaveBeenCalledTimes(1)
    scan.mockRestore()
    const recoveryKeeper = await arkade.Arkade.connect({ arkade: founder.arkProvider, indexer, network: founder.network })
    clients.push(recoveryKeeper)
    const outstanding = [ordered[0], ordered[2]]
    const [remainingTickets, remainingLiquidity] = await Promise.all([
      discoverBeaconOrders(recoveryKeeper, descriptor),
      liquidity.discoverLiquidityOrders(recoveryKeeper, descriptor),
    ])
    expect(remainingTickets.map(item => item.coin.txid).sort()).toEqual(outstanding.slice().sort())
    expect(remainingLiquidity.map(item => item.coin.txid)).toContain(queued)
    for (const id of outstanding) {
      expect((await vtxo(id, 0)).createdAt.getTime()).toBeGreaterThan(pendingWithdrawal.coin.createdAt.getTime())
    }

    const recoveryRetries = new BeaconOrderRetries()
    const recoverNext = () => executeBeaconStep(recoveryKeeper, descriptor, { retries: recoveryRetries, recoveryOnly: true })
    const returned = await recoverNext()
    expect(returned.action).toBe('refunded')
    const withdrawalSpend = await waitForIndexedResult('LP refund after restart', async () =>
      (await vtxo(queued, 0)).arkTxId || undefined)
    expect(withdrawalSpend).toBe(returned.txid)
    for (const id of outstanding) expect(isVtxoSpent(await vtxo(id, 0))).toBe(false)
    const back = await vtxo(returned.txid!, 0)
    expect(back.script).toBe(ownerScript(pendingWithdrawal.order.payout))
    expect(back.assets).toEqual(paid.assets)
    expect(back.value).toBe(paid.value)
    expect(await refundNextBeaconOrder(recoveryKeeper, descriptor, recoveryRetries, undefined, 'liquidity'))
      .toEqual({ action: 'waiting' })
    const secondReturn = await refundNextBeaconOrder(recoveryKeeper, descriptor, recoveryRetries, undefined, 'wager')
    expect(secondReturn.action).toBe('refunded')
    const lastReturn = await recoverNext()
    expect(lastReturn.action).toBe('refunded')
    expect(new Set([firstReturn.txid, returned.txid, secondReturn.txid, lastReturn.txid]).size).toBe(4)
    for (const ticket of backlog) {
      // The final refund can return before its successor reaches the index.
      // Only retry a missing receipt. A different outcome must fail immediately.
      const receipt = await waitForIndexedResult('wager refund ' + ticket,
        () => recoverBeaconReceipt(playerClient, descriptor, ticket))
      expect(receipt).toBe('refunded')
    }
    expect((await head(lastIdle.coin)).state).toEqual(lastIdle.state)
    expect(await recoverLiquidityOutcome(keeper, descriptor, queued)).toMatchObject({
      txid: returned.txid, refunded: true, memberSats: BigInt(paid.value), memberShares: quote.mintedShares - burn,
    })

    const olderStake = Number(lastIdle.state.navSats / 5n)
    const olderId = await stageBeaconOrder(player, playerClient, descriptor, olderStake, 'heads', async () => {}, 120)
    const older = await order(olderId)
    const olderCreated = (await vtxo(olderId, 0)).createdAt.getTime()
    await sleep(Math.max(0, Math.floor(olderCreated / 1000) * 1000 + 1001 - Date.now()))
    const laterShares = 4_000_000_000n
    const laterId = await stageLiquidityOrder(member, memberClient, descriptor, 'withdraw', laterShares,
      1n, async () => {}, 120, { txid: returned.txid!, vout: 0 })
    const later = await intent(laterId)
    expect(later.coin.createdAt.getTime()).toBeGreaterThan(olderCreated)
    expect(() => buildBeaconAdmission(keeper, descriptor, lastIdle, [older], freshRound(), later)).toThrow(/exposure/i)

    const freshKeeper = await arkade.Arkade.connect({ arkade: founder.arkProvider, indexer, network: founder.network })
    clients.push(freshKeeper)
    const freshRetries = new BeaconOrderRetries()
    const olderAdmission = await executeBeaconStep(freshKeeper, descriptor, { retries: freshRetries })
    expect(olderAdmission.action).toBe('admitted')
    expect(isVtxoSpent(await vtxo(laterId, 0))).toBe(false)
    expect((await vtxo(olderId, 0)).arkTxId).toBe(olderAdmission.txid)
    const olderFunded = await head({ txid: olderAdmission.txid!, vout: 0 })
    const afterOlder = await settle(olderFunded, [olderId])
    const laterQuote = quoteVaultWithdrawal(afterOlder.state.navSats, afterOlder.state.supply,
      laterShares, descriptor.beacon.withdrawalFeeBps)
    const laterFill = await executeBeaconStep(freshKeeper, descriptor, { retries: freshRetries })
    expect(laterFill.action).toBe('liquidity')
    const afterLater = await head({ txid: laterFill.txid!, vout: 0 })
    expect(afterLater.state).toMatchObject({
      phase: 'idle', navSats: laterQuote.nextNavSats, supply: laterQuote.nextSupply,
    })
    expect(await recoverLiquidityOutcome(freshKeeper, descriptor, laterId)).toMatchObject({
      txid: laterFill.txid, refunded: false, memberSats: BigInt(later.coin.value) + laterQuote.payoutSats,
    })
  } finally {
    db.close()
    for (const client of clients) client.dispose()
    for (const wallet of wallets) await wallet.dispose()
  }
}, 180_000)

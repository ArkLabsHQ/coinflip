import 'fake-indexeddb/auto'
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { arkade, SingleKey, Transaction } from '@arkade-os/sdk'
import { timeOfRound } from '@arkade-os/spellbook/quicknet-clock'
import { base64, hex } from '@scure/base'
import Database from 'better-sqlite3'
import { BEACON_SCHEMA, BeaconService, OperatorProofGate, SQLiteBeaconReceipts } from 'arkade-coinflip-server'
import { makePoolAdapter } from 'arkade-coinflip-server/dist/pool/adapter.js'
import { POOL_SCHEMA, SQLitePoolRepository } from 'arkade-coinflip-server/dist/pool/repository.js'
import {
  executeBeaconStep, recoverIndexedBeaconBatch, recoverRetiredBeaconBatch, stageBeaconOrder, verifyIndexedBeaconReceipt,
} from 'arkade-coinflip/dist/beacon-vault.js'
import {
  bootstrapPool, createPoolGameVault, poolGameSnapshot, readPoolGamePosition, type PoolBootstrapJournal,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { inspectRetiredPool, summarizePoolReadiness } from 'arkade-coinflip/dist/pool-readiness.js'
import { expect, it, vi } from 'vitest'
import { withdrawVaultLiquidity } from './beaconLiquidity'

it('replays a rejected batch after an external settlement and final LP withdrawal', async () => {
  const { createTestWallet, fundWallet, regtest } = await import('../../packages/e2e/src/helpers')
  const { waitForVaultHead, waitForIndexedResult } = await import('../../packages/e2e/src/test-helpers/await-beacon-index')
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-retirement-'))
  const paths = { idle: join(directory, 'keeper.db'), renewing: join(directory, 'renewal-keeper.db') }
  let founder: Awaited<ReturnType<typeof createTestWallet>> | undefined
  let player: Awaited<ReturnType<typeof createTestWallet>> | undefined
  let client: arkade.Arkade | undefined
  try {
    founder = await createTestWallet(SingleKey.fromRandomBytes(), { concurrentSpending: true })
    player = await createTestWallet(SingleKey.fromRandomBytes(), { concurrentSpending: true })
    expect((await founder.getArkadeInfo({ requireLive: true })).network).toBe('regtest')
    await fundWallet(founder, 150_000)
    await fundWallet(player, 50_000)
    client = await arkade.Arkade.connect({ arkade: player.arkProvider, indexer: player.indexerProvider, network: player.network })
    let bootstrap: PoolBootstrapJournal | undefined
    const { descriptor } = await bootstrapPool(founder, {
      name: 'Retiring Arcade vault', initialNavSats: '100000', network: 'regtest', operatorUrl: regtest.ark,
      minHouseEdgeBps: 100, maxStakeBps: 2000, beacon: { depositFeeBps: 50, withdrawalFeeBps: 75, games: 2, admissionProof: 1 },
    }, { load: async () => bootstrap, save: async saved => { bootstrap = structuredClone(saved) } })
    const vault = createPoolGameVault(client, descriptor)
    const indexer = founder.indexerProvider
    const position = () => readPoolGamePosition(vault, descriptor, indexer)
    const orders = [
      await stageBeaconOrder(player, client, descriptor, 500, 'heads', async () => {}, 120),
      await stageBeaconOrder(player, client, descriptor, 500, 'tails', async () => {}, 120),
    ]
    const admission = await executeBeaconStep(client, descriptor)
    if (!admission.txid) throw new Error('Expected the batch admission')
    const funded = await waitForVaultHead(position, { txid: admission.txid, vout: 0 })
    if (!funded.state.batch) throw new Error('Expected a funded batch')
    const failed = { txid: funded.coin.txid, round: funded.state.batch.round }
    const asset = descriptor.controlAssetId
    for (const [mode, filename] of Object.entries(paths)) {
      const first = openReceipts(filename)
      try {
        await first.receipts.setAdmissionHeld(asset, true, failed)
        if (mode === 'renewing') {
          expect(await first.pool.claimRenewal('pending-renewal', { txid: failed.txid, vout: 0 })).toBe(true)
          await first.pool.updateOperation('pending-renewal', 'pending')
        }
      } finally { first.close() }
    }

    await delay(Math.max(0, timeOfRound(failed.round) * 1000 - Date.now() + 1500))
    const settlement = await executeBeaconStep(client, descriptor, { expectedRound: failed.round })
    expect(settlement.action).toBe('settled')
    if (!settlement.txid || !settlement.receipts) throw new Error('Expected an indexed settlement and its receipts')
    expect(settlement.receipts.map(receipt => receipt.orderTxid)).toEqual(expect.arrayContaining(orders))
    expect(settlement.receipts).toHaveLength(orders.length)
    const idle = await waitForVaultHead(position, { txid: settlement.txid, vout: 0 })
    await expect(inspectRetiredPool(client, descriptor)).rejects.toThrow('No unique final vault spend')
    const burn = await withdrawVaultLiquidity(founder, client, descriptor, idle.state.supply, idle.state.navSats)
    await waitForIndexedResult('retired vault', async () => (await position()) === undefined ? true : undefined)
    const aliases = vi.fn()
    expect(await recoverRetiredBeaconBatch(client, descriptor, { ...failed, round: failed.round + 1 }, aliases)).toBeUndefined()
    await expect(recoverIndexedBeaconBatch(client, descriptor, poolGameSnapshot(idle), failed, aliases))
      .rejects.toThrow('No unique unspent vault output')
    const playerIndex = player.indexerProvider
    const [withdrawal] = (await playerIndex.getVirtualTxs([burn])).txs
      .map(encoded => Transaction.fromPSBT(base64.decode(encoded)))
      .filter(candidate => candidate.id === burn)
    const carrierCheckpoint = hex.encode(withdrawal.getInput(1).txid!)
    const missingCheckpoint = hideTransaction(playerIndex, carrierCheckpoint)
    try {
      await expect(recoverRetiredBeaconBatch(client, descriptor, failed, aliases)).rejects.toThrow()
      expect(missingCheckpoint.mock.calls.some(([ids]) => ids.includes(carrierCheckpoint))).toBe(true)
      expect(aliases).not.toHaveBeenCalled()
    } finally { missingCheckpoint.mockRestore() }
    expect(await recoverRetiredBeaconBatch(client, descriptor, failed, aliases)).toEqual(settlement.receipts)
    expect(aliases).toHaveBeenCalledExactlyOnceWith([failed.txid])
    for (const receipt of settlement.receipts) {
      expect(await verifyIndexedBeaconReceipt(client, descriptor, receipt))
        .toMatchObject({ admissionTxid: failed.txid, settlementTxid: settlement.txid })
    }

    const ticket = { admissionTxid: failed.txid, headTxid: failed.txid, settlementTxid: settlement.txid, round: failed.round }
    const retired = await inspectRetiredPool(client, descriptor, ticket)
    const paid = settlement.receipts.reduce((sum, receipt) => sum + receipt.payoutSats, 0)
    expect(retired).toMatchObject({
      lastIdleTxid: settlement.txid, burnTxid: burn, sharesBurned: idle.state.supply.toString(),
      finalWithdrawalSats: idle.state.navSats.toString(), withdrawalsSats: idle.state.navSats.toString(),
      supply: '0', equitySats: '0', paidSats: String(paid), gamePnlSats: String(1000 - paid), lockedStakeSats: '0',
    })
    await expect(inspectRetiredPool(client, descriptor, { ...ticket, settlementTxid: burn }))
      .rejects.toThrow('Receipt is outside the retired vault history')
    const audit = summarizePoolReadiness([{ id: 'primary', retired }])
    expect(audit.checkedIdle).toEqual([])
    expect(audit.coverage.every(row => !row.pools.length)).toBe(true)
    const duplicate = summarizePoolReadiness([{ id: 'primary', retired }, { id: 'other', retired }])
    expect(duplicate.pools).toEqual(['primary', 'other'].map(id =>
      expect.objectContaining({ id, retired: expect.objectContaining({ blockers: ['shared-vault'] }) })))

    const open = async (filename: string) => {
      const store = openReceipts(filename)
      const gate = new OperatorProofGate(['primary'])
      const marker = await store.receipts.rejectedBatch(asset)
      gate.restored('primary', await store.receipts.lastRejection(), marker ? asset : undefined)
      const keeper = new BeaconService(founder!, {
        bootstrap: async () => ({
          status: 'ready', descriptor_json: JSON.stringify(descriptor), request_json: '{}', journal_json: null, error: null,
        }),
        activeRenewal: () => store.pool.activeRenewal(),
      }, makePoolAdapter(founder!), store.receipts, async () => {}, undefined, gate)
      return { ...store, gate, keeper, stop: () => { keeper.stop(); store.close() } }
    }
    for (const [mode, filename] of Object.entries(paths)) {
      const runtime = await open(filename)
      const blocked = hideTransaction(indexer, burn)
      let cutoff: number
      let renewal
      try {
        renewal = await runtime.pool.activeRenewal()
        if (mode === 'renewing') expect(renewal).toMatchObject({ status: 'pending', head_txid: failed.txid })
        else expect(renewal).toBeUndefined()
        expect(await runtime.receipts.rejectedBatch(asset)).toEqual(failed)
        cutoff = await runtime.receipts.lastRejection()
        await runtime.keeper.tick().catch(() => undefined)
        expect(runtime.gate.status().rejectedBatches).toBe(1)
        expect(await runtime.receipts.rejectedBatch(asset)).toEqual(failed)
        expect(await runtime.receipts.recent()).toEqual([])
        const requestedBurn = blocked.mock.calls.some(([ids]) => ids.includes(burn))
        blocked.mockRestore()

        const now = Date.now.bind(Date)
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 65_000)
        try { await runtime.keeper.tick() }
        finally { clock.mockRestore() }
        expect(runtime.gate.status().rejectedBatches, mode).toBe(0)
        expect(requestedBurn).toBe(true)
        expect(await runtime.receipts.admissionHeld(asset)).toBe(false)
        for (const receipt of settlement.receipts) expect(await runtime.receipts.receipt(receipt.orderTxid)).toEqual(receipt)
      } finally {
        blocked.mockRestore()
        runtime.stop()
      }

      const restarted = await open(filename)
      try {
        expect(restarted.gate.status()).toMatchObject({ complete: true, rejectedBatches: 0, lastRejectedAtMs: cutoff })
        expect(await restarted.receipts.rejectedBatch(asset)).toBeUndefined()
        expect(await restarted.receipts.admissionHeld(asset)).toBe(false)
        expect(await restarted.pool.activeRenewal()).toEqual(renewal)
        const report = await restarted.keeper.retirement()
        expect(report).toMatchObject({
          lastIdleTxid: settlement.txid, burnTxid: burn, sharesBurned: idle.state.supply.toString(),
          finalWithdrawalSats: idle.state.navSats.toString(), withdrawalsSats: idle.state.navSats.toString(),
          supply: '0', equitySats: '0', paidSats: String(paid), gamePnlSats: String(1000 - paid), lockedStakeSats: '0',
        })
        expect(await restarted.keeper.state()).toMatchObject({
          snapshot: null, recent: expect.arrayContaining(settlement.receipts),
        })
      } finally { restarted.stop() }
    }
  } finally {
    await client?.dispose()
    await player?.dispose()
    await founder?.dispose()
    vi.unstubAllGlobals()
    for (const filename of Object.values(paths)) rmSync(filename, { force: true })
    rmdirSync(directory)
  }
}, 120_000)

function openReceipts(filename: string) {
  const db = new Database(filename)
  db.exec(BEACON_SCHEMA)
  db.exec(POOL_SCHEMA)
  const executor = {
    run: async (sql: string, params: unknown[] = []) => { db.prepare(sql).run(...params) },
    get: async <T>(sql: string, params: unknown[] = []) => db.prepare(sql).get(...params) as T | undefined,
    all: async <T>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...params) as T[],
  }
  return { receipts: new SQLiteBeaconReceipts(executor), pool: new SQLitePoolRepository(executor), close: () => db.close() }
}

function hideTransaction(indexer: NonNullable<arkade.Arkade['indexer']>, txid: string) {
  const read = indexer.getVirtualTxs.bind(indexer)
  return vi.spyOn(indexer, 'getVirtualTxs').mockImplementation(async (ids, options) => {
    const visible = ids.filter(id => id !== txid)
    return visible.length ? read(visible, options) : { txs: [] }
  })
}

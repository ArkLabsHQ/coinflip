import Database from 'better-sqlite3'
import express from 'express'
import request from 'supertest'
import { ArkAddress, SingleKey, networks, type arkade, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import type { PoolGameDescriptor } from 'arkade-coinflip'
import { readElasticPoolSnapshots } from 'arkade-coinflip/dist/pool-game-vault.js'
import { stageLiquidityOrder } from 'arkade-coinflip/dist/liquidity-input.js'
import { BEACON_SCHEMA, SQLiteBeaconReceipts, createBeaconAdminRoutes, type BeaconService } from 'arkade-coinflip-server'
import { founderRedemption } from 'arkade-coinflip-server/dist/beacon/retire.js'

jest.mock('arkade-coinflip/dist/pool-game-vault.js', () => ({
  ...jest.requireActual('arkade-coinflip/dist/pool-game-vault.js'),
  readElasticPoolSnapshots: jest.fn(), verifyPoolBootstrap: jest.fn(),
}))
jest.mock('arkade-coinflip/dist/liquidity-input.js', () => ({
  ...jest.requireActual('arkade-coinflip/dist/liquidity-input.js'), stageLiquidityOrder: jest.fn(),
}))

const controlAssetId = '01'.repeat(32) + '0000', revision = 'ab'.repeat(32), retirementTxid = 'cd'.repeat(32)
const path = '/api/admin/beacon/'
function routes() {
  const change = jest.fn(), bootstrap = jest.fn(), archiveRetired = jest.fn()
  const retireFounder = jest.fn()
  const beacon = { attachGames: () => ({ change }), retireFounder } as unknown as BeaconService
  const app = express().use(express.json()).use(createBeaconAdminRoutes({
    bootstrap, archiveRetired, bootstrapStatus: async () => 'unconfigured',
  }, beacon, undefined, Array(4).fill(beacon)))
  return { app, retireFounder, bootstrap, archiveRetired, change }
}

it('requires a separate review and explicit confirmation for each privileged action', async () => {
  const { app, retireFounder, bootstrap } = routes()
  const body = { controlAssetId, revision }
  await request(app).post(path + 'bootstrap').send({ beacon: { elasticDirect: 1, drand: 'evmnet' } }).expect(409)
  expect(bootstrap).not.toHaveBeenCalled()
  await request(app).post(path + 'retire').send(body).expect(400)
  await request(app).post(path + 'archive').send({ ...body, confirm: 'archive' }).expect(400)
  expect(retireFounder).not.toHaveBeenCalled()
  retireFounder.mockResolvedValueOnce({ ...body, status: 'ready' }).mockResolvedValueOnce({ status: 'pending' })
    .mockResolvedValueOnce({ status: 'pending' }).mockResolvedValueOnce({ status: 'archived' })
  await request(app).get(path + 'retire').expect('Cache-Control', 'no-store').expect(200)
  await request(app).post(path + 'retire').send({ ...body, confirm: 'retire' }).expect(202)
  const archive = { ...body, confirm: 'archive', retirementTxid }
  await request(app).post(path + 'archive').send(archive).expect(409)
  await request(app).post(path + 'archive').send(archive).expect(200)
  expect(retireFounder.mock.calls[3][1]).toEqual(archive)
})

it('prevents a second withdrawal or a simultaneous capacity change during retirement', async () => {
  const { app, retireFounder, change } = routes()
  let done!: () => void
  const busy = new Promise<void>(resolve => { done = resolve })
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  retireFounder.mockImplementation(async () => { entered(); await busy; return { status: 'pending' } })
  const attempt = () => request(app).post(path + 'retire').send({ controlAssetId, revision, confirm: 'retire' })
  const first = attempt().expect(202).then(response => response.status)
  await started
  try {
    await attempt().expect(409)
    await request(app).post(path + 'scale').send({ mode: 'auto' }).expect(409)
    expect(change).not.toHaveBeenCalled()
  } finally { done() }
  expect(await first).toBe(202)
})

it('persists one original redemption per pool and rejects stale journal writers', async () => {
  const db = new Database(':memory:')
  try {
    db.exec(BEACON_SCHEMA)
    const sql = {
      run: async (query: string, values: unknown[] = []) => { db.prepare(query).run(...values) },
      get: async <T>(query: string, values: unknown[] = []) => db.prepare(query).get(...values) as T | undefined,
      all: async <T>(query: string, values: unknown[] = []) => db.prepare(query).all(...values) as T[],
    }
    const original = new SQLiteBeaconReceipts(sql).redemptions
    await original.save(controlAssetId, undefined, '{"id":1}')
    const restored = new SQLiteBeaconReceipts(sql).redemptions
    await expect(restored.save(controlAssetId, undefined, '{}')).rejects.toThrow('journal changed')
    await restored.save(controlAssetId, '{"id":1}', '{"id":1,"confirmed":true}')
    await expect(original.save(controlAssetId, '{"id":1}', '{}')).rejects.toThrow('journal changed')
    expect(await restored.load(controlAssetId)).toBe('{"id":1,"confirmed":true}')
  } finally { db.close() }
})

it.each([undefined, 1] as const)('rechecks the queue, founder shares and all five heads for partialFill=%s', async partialFill => {
  const key = await SingleKey.fromRandomBytes().xOnlyPublicKey(), network = networks.regtest
  const address = new ArkAddress(key, key, 'tark')
  const bank = {
    network: 'regtest', controlAssetId, shareAssetId: '01'.repeat(32) + '0100',
    operatorPubkey: hex.encode(key), operatorPayoutPkScript: hex.encode(address.pkScript),
    operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000,
    beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75, directAdmission: 1, pairedDirect: 1, fastSettlement: 1,
      elasticDirect: 1, atomicLiquidity: 1, admissionProof: 1, drand: 'evmnet', partialFill },
  } as PoolGameDescriptor
  const coin = { txid: revision, vout: 0, value: 330, script: bank.operatorPayoutPkScript, assets: [{ assetId: bank.shareAssetId, amount: 1000n }] }
  let queued = false
  const wallet = {
    network, identity: { xOnlyPublicKey: async () => key }, getAddress: async () => address.encode(),
    getArkadeInfo: async () => ({ network: 'regtest' }), getSpendableVtxos: async () => [coin],
    indexerProvider: { getVtxos: async ({ outpoints }: { outpoints?: unknown[] }) => ({ vtxos: outpoints || queued ? [coin] : [] }) },
  } as unknown as Wallet
  const client = { network, operatorKey: key, serverKey: key, serverExitDelay: 1536n, operatorExitDelay: 1536n } as unknown as arkade.Arkade
  const heads = Array.from({ length: 5 }, (_, vout) => ({
    outpoint: { txid: retirementTxid, vout }, phase: 'idle', readyForOperations: true, activeCount: 0,
    navSats: vout ? '0' : '100000', supply: '1000',
  }))
  const snapshots = jest.mocked(readElasticPoolSnapshots)
  snapshots.mockResolvedValue(heads as unknown as Awaited<ReturnType<typeof readElasticPoolSnapshots>>)
  const run = (rev?: string) => founderRedemption(wallet, client, bank,
    { load: async () => undefined, save: jest.fn() }, async () => {}, rev ? { confirm: 'retire', controlAssetId, revision: rev } : undefined)
  const view = await run()
  if (!('revision' in view)) throw new Error('Review missing')
  expect(view).toMatchObject({ status: 'ready', navSats: '100000', supply: '1000' })
  queued = true
  await expect(run(view.revision)).rejects.toThrow('outstanding LP')
  queued = false
  coin.assets[0].amount = 999n
  await expect(run(view.revision)).rejects.toThrow('every outstanding share')
  coin.assets[0].amount = 1000n
  heads[3].phase = 'funded'
  await expect(run(view.revision)).rejects.toThrow('fresh and idle')
  heads[3].phase = 'idle'
  heads[2].outpoint.txid = revision
  await expect(run(view.revision)).rejects.toThrow('Review the current pool')
  expect(stageLiquidityOrder).not.toHaveBeenCalled()
  heads[2].outpoint.txid = retirementTxid
  jest.mocked(stageLiquidityOrder).mockResolvedValueOnce(revision)
  await expect(run(view.revision)).resolves.toMatchObject({ status: 'pending', orderTxid: revision })
  expect(stageLiquidityOrder).toHaveBeenCalledWith(wallet, client, bank, 'withdraw', 1000n, 100000n,
    expect.any(Function), 120, { txid: coin.txid, vout: coin.vout }, expect.any(Function))
  jest.mocked(stageLiquidityOrder).mockClear()
})

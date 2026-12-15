import { arkade, ArkAddress, asset, Extension, P2A, Transaction, UnknownPacket, type Wallet } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import Database from 'better-sqlite3'
import express from 'express'
import request from 'supertest'
import { confirmedRetirement, createRetirementRoutes, restoreRetirementHold, retirementGate } from 'arkade-coinflip-server/dist/admin/retire.js'
import { AdminWork } from 'arkade-coinflip-server/dist/shutdown.js'
import {
  readPoolGamePosition, submitPoolWalletStage, type PoolBootstrapStage, type PoolGameDescriptor,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import {
  recoverLiquidityOutcome, stageLiquidityOrder,
} from 'arkade-coinflip/dist/liquidity-input.js'
import { encodeLiquidityOrder, LIQUIDITY_ORDER_PACKET } from 'arkade-coinflip/dist/liquidity-order.js'
import { readRetiredPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import { sqlite } from './test-helpers/keeper-store'

jest.mock('arkade-coinflip/dist/pool-game-vault.js', () => ({
  ...jest.requireActual('arkade-coinflip/dist/pool-game-vault.js'),
  createPoolGameVault: jest.fn(), readPoolGamePosition: jest.fn(),
  verifyPoolBootstrap: jest.fn(), poolGameSnapshot: () => ({ readyForOperations: true }),
  poolInputPolicy: () => ({ minTTL: 6000 }), verifyPoolWalletStage: jest.fn(async () => false),
  submitPoolWalletStage: jest.fn(),
}))
jest.mock('arkade-coinflip/dist/liquidity-input.js', () => ({
  liquidityOrderContract: () => ({ pkScript: hex.decode('5120' + '99'.repeat(32)) }),
  stageLiquidityOrder: jest.fn(), recoverLiquidityOutcome: jest.fn(), refundLiquidityOrder: jest.fn(),
}))
jest.mock('arkade-coinflip/dist/pool-activity.js', () => ({ readRetiredPoolActivity: jest.fn() }))

const route = '/api/admin/beacon/retirement'
const operatorUrl = 'https://mutinynet.arkade.sh'
const key = hex.decode('97'.repeat(32))
const address = new ArkAddress(key, key, 'tark').encode()
const payout = ArkAddress.decode(address).pkScript
const descriptor = {
  network: 'mutinynet', operatorUrl, bootstrapTxid: 'ebfb0ca37e1f8ddeca23ec624c493ef37b78bd779f1d1887ffd2c36b086f39d8',
  controlAssetId: 'aa'.repeat(32) + '0000', shareAssetId: 'aa'.repeat(32) + '0100',
  operatorPayoutPkScript: hex.encode(payout),
  beacon: { games: 2, pairedDirect: 1, directAdmission: 1, atomicLiquidity: 1, admissionProof: 1, drand: 'evmnet' },
} as PoolGameDescriptor
const lot = { txid: 'bb'.repeat(32), vout: 1 }
const supply = 20_000_000_000n

function stage(minimum: bigint, owner = payout.slice(2)): PoolBootstrapStage {
  const tx = new Transaction({ version: 3 })
  tx.addInput({ txid: 'ee'.repeat(32), index: 0 })
  tx.addOutput({ script: hex.decode('5120' + '99'.repeat(32)), amount: 330n })
  tx.addOutput(Extension.create([
    asset.Packet.create([asset.AssetGroup.create(asset.AssetId.fromString(descriptor.shareAssetId), null,
      [asset.AssetInput.create(0, supply)], [asset.AssetOutput.create(0, supply)], [])]),
    new UnknownPacket(LIQUIDITY_ORDER_PACKET, encodeLiquidityOrder({
      kind: 'withdraw', amount: supply, minimum, payout: owner,
      expires: Math.floor(Date.now() / 1000) + 60, nonce: new Uint8Array(16),
    })),
  ]).txOut())
  tx.addOutput({ script: P2A.script, amount: 0n })
  return { arkTxid: tx.id, arkTx: base64.encode(tx.toPSBT()), checkpointTxs: [], inputOutpoints: [lot], submitted: false }
}

function fixture() {
  const db = new Database(':memory:')
  const store = sqlite(db)
  let shares = supply
  let active = descriptor
  let navSats = 10_000n
  const release = jest.fn()
  const reserveVtxos = jest.fn().mockImplementation(outpoints => ({ outpoints, release }))
  const wallet = {
    network: { name: 'mutinynet' }, arkProvider: { serverUrl: operatorUrl }, indexerProvider: {},
    reserveVtxos, getAddress: async () => address,
    getSpendableVtxos: async () => [{ ...lot, script: hex.encode(payout), value: 330,
      assets: [{ assetId: descriptor.shareAssetId, amount: shares }], expiresAt: new Date(Date.now() + 10_000_000) }],
  } as unknown as Wallet
  const fence = jest.fn()
  const app = () => express().use(express.json()).use(createRetirementRoutes(wallet, store, {
    descriptor: async () => active,
  }, new AdminWork(), fence))
  jest.mocked(readPoolGamePosition).mockImplementation(async (_vault, policy) => ({
    coin: { txid: 'dd'.repeat(32), vout: policy.controlAssetId === active.controlAssetId ? 0 : 2 },
    state: { phase: 'idle', supply, navSats },
  }) as Awaited<ReturnType<typeof readPoolGamePosition>>)
  return { db, store, wallet, fence, app, reserveVtxos, release,
    changePool: (bootstrapTxid: string) => { active = { ...active, bootstrapTxid } },
    changeShares: (newShares: bigint) => { shares = newShares },
    changeEquity: (equity: bigint) => { navSats = equity },
  }
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.spyOn(arkade.Arkade, 'connect').mockResolvedValue({ dispose: async () => {} } as unknown as arkade.Arkade)
})
afterEach(() => jest.restoreAllMocks())

it('requires the pinned pool, the full share lot and the terms reviewed before fencing', async () => {
  const f = fixture()
  try {
    const api = request(f.app())
    f.changePool('731a445fa1a24017c5fd471214af5627bb02cd6ffc3fb7287ac58ba23762f421')
    await api.get(route).expect(200).expect(res => expect(res.body.status).toBe('unavailable'))
    f.changePool(descriptor.bootstrapTxid)
    f.changeShares(supply - 1n)
    await api.get(route).expect(200).expect(res => expect(res.body.reason).toMatch(/all shares/))
    f.changeShares(supply)
    const { body } = await api.get(route).expect(200)
    expect(body).toMatchObject({ status: 'ready', equity: '20000', supply: String(supply), address })
    f.changeEquity(9_000n)
    await api.post(route).send({ action: 'retire', revision: body.revision }).expect(409)
    expect(f.fence.mock.calls).toEqual([[true], [false]])
    expect(stageLiquidityOrder).not.toHaveBeenCalled()
  } finally { f.db.close() }
})

it('keeps the original order after a lost response and only confirms retirement when both vaults closed', async () => {
  const f = fixture()
  try {
    let api = request(f.app())
    const original = stage(20_000n)
    const orderTxid = original.arkTxid
    const settlement = 'ff'.repeat(32)
    jest.mocked(stageLiquidityOrder).mockImplementation(async (_wallet, _client, _descriptor,
      kind, amount, minimum, save, _validFor, approvedLot) => {
      expect({ kind, amount, minimum, approvedLot }).toEqual({ kind: 'withdraw', amount: supply, minimum: 20_000n, approvedLot: lot })
      await save(original)
      await save({ ...original, submitted: true })
      throw new Error('dropped operator reply')
    })
    const { body } = await api.get(route).expect(200)
    await api.post(route).send({ action: 'retire', revision: body.revision }).expect(503)
    await expect(restoreRetirementHold(f.wallet, f.store)).resolves.toBe(true)
    const gate = await retirementGate(f.store)
    const withdrawal = { coin: { txid: orderTxid, vout: 0 }, order: { kind: 'withdraw', amount: supply, minimum: 20_000n } }
    const snapshots = body.heads.map((outpoint: unknown) => ({ outpoint, phase: 'idle', supply: String(supply), navSats: '10000' }))
    const canFill = (order = withdrawal) => gate(order as Parameters<typeof gate>[0], snapshots)
    expect(canFill()).toBe(true)
    expect(canFill({ ...withdrawal, coin: { txid: settlement, vout: 0 } })).toBe(false)
    expect(canFill({ ...withdrawal, order: { ...withdrawal.order, kind: 'deposit' } })).toBe(false)
    snapshots[1].supply = String(supply + 1n)
    expect(canFill()).toBe(false)
    snapshots[1].supply = String(supply)
    snapshots[0].outpoint = { txid: '77'.repeat(32), vout: 0 }
    expect(canFill()).toBe(false)
    expect(f.reserveVtxos).toHaveBeenCalledTimes(1)
    expect(f.reserveVtxos).toHaveBeenCalledWith([lot])
    expect(f.fence.mock.calls).toEqual([[true]])
    api = request(f.app())
    const { body: pending } = await api.get(route).expect(200)
    expect(pending).toMatchObject({ status: 'funding', orderTxid })
    jest.mocked(submitPoolWalletStage).mockImplementation(async (_wallet, signed, save) => {
      expect(signed.arkTxid).toBe(orderTxid)
      const confirmed = { ...signed, confirmed: true }
      await save(confirmed)
      return confirmed
    })
    await api.post(route).send({ action: 'resume', revision: pending.revision }).expect(200)
      .expect(res => expect(res.body).toMatchObject({ status: 'pending', orderTxid }))
    expect(f.release).toHaveBeenCalledTimes(1)
    jest.mocked(recoverLiquidityOutcome).mockResolvedValue({
      txid: settlement, refunded: false, memberSats: 20_330n, memberShares: 0n,
      order: { kind: 'withdraw', payout: payout.slice(2), amount: supply, minimum: 20_000n, expires: 0, nonce: new Uint8Array(16) },
    })
    jest.mocked(readRetiredPoolActivity).mockRejectedValueOnce(new Error('Both heads have not indexed their closure'))
    await api.get(route).expect(200).expect(res => expect(res.body.status).toBe('pending'))
    jest.mocked(readRetiredPoolActivity).mockResolvedValue({
      burnTxid: settlement, sharesBurned: String(supply), finalWithdrawalSats: '20000',
    } as Awaited<ReturnType<typeof readRetiredPoolActivity>>)
    await api.get(route).expect(200).expect(res => expect(res.body).toMatchObject({
      status: 'retired', txid: settlement, orderTxid, returnedSats: '20330',
    }))
    const closing = (await api.get(route)).body
    await api.post(route).send({ action: 'resume', revision: closing.revision }).expect(409)
    expect(await confirmedRetirement(f.store)).toBeUndefined()
    jest.spyOn(f.wallet, 'getSpendableVtxos').mockResolvedValue([660, 20_330].map((value, vout) =>
      ({ txid: settlement, vout, value, script: hex.encode(payout) })) as Awaited<ReturnType<Wallet['getSpendableVtxos']>>)
    await api.post(route).send({ action: 'resume', revision: closing.revision }).expect(200)
    expect(await confirmedRetirement(f.store)).toBe(orderTxid)
    expect((await api.get(route)).body.recorded).toBe(true)
    expect(stageLiquidityOrder).toHaveBeenCalledTimes(1)
  } finally { f.db.close() }
})

it('rejects a stage that changes the signed minimum or payout destination', async () => {
  const f = fixture()
  try {
    const api = request(f.app())
    const { body } = await api.get(route).expect(200)
    for (const candidate of [stage(19_999n), stage(20_000n, new Uint8Array(32))]) {
      jest.mocked(stageLiquidityOrder).mockImplementation(async (_wallet, _client, _descriptor, _kind, _amount, _minimum, save) => {
        await save(candidate)
        return candidate.arkTxid
      })
      await api.post(route).send({ action: 'retire', revision: body.revision }).expect(409)
      await expect(restoreRetirementHold(f.wallet, f.store)).resolves.toBe(false)
    }
    expect(f.reserveVtxos).not.toHaveBeenCalled()
  } finally { f.db.close() }
})

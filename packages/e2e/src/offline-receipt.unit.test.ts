import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { asset, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { quicknetRandomness, timeOfRound } from 'arkade-coinflip/dist/beacon/index.js'
import { drawFlip, encodeTicket, verifyTableReceipt, type FlipReceipt } from 'arkade-coinflip/dist/beacon-receipt.js'
import type { PoolGameDescriptor } from 'arkade-coinflip'
import { hashSync } from 'bcryptjs'
import request from 'supertest'

type ServerModule = typeof import('arkade-coinflip-server')
type StorageModule = typeof import('arkade-coinflip-server/dist/db.js')
type WalletModule = typeof import('arkade-coinflip-server/dist/wallet.js')
type Runtime = Awaited<ReturnType<ServerModule['bootstrap']>>

const originalEnv = process.env
const adminUser = 'operator'
const adminPassword = 'test-password'
const publicKey = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const descriptor: PoolGameDescriptor = {
  version: 1, name: 'Main vault', network: 'regtest', operatorUrl: 'https://operator.invalid',
  controlAssetId: asset.AssetId.create('01'.repeat(32), 0).toString(),
  shareAssetId: asset.AssetId.create('01'.repeat(32), 1).toString(),
  operatorPubkey: publicKey, operatorPayoutPkScript: '5120' + publicKey,
  bootstrapTxid: '02'.repeat(32), checkpointPsbts: ['', ''],
  operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000,
  beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75 },
}
const round = 34739869
const signature = 'b4e8d7936bbd0a2b935855bc4bff29855c95ad2e4ec86d19474f959e518af12227cbf88be4cdd70c22d7752ed4e22438'
const ticket = encodeTicket(hex.decode(descriptor.operatorPayoutPkScript), 500, 'heads', timeOfRound(round) + 45, new Uint8Array(16).fill(1))

function signedReceipt(orderTxid: string, txid: string, edgeBps = descriptor.minHouseEdgeBps): FlipReceipt {
  const { side, result, code, roll, stakeSats, payoutSats } = drawFlip(hex.decode(signature), ticket, 0, edgeBps)
  return { orderTxid, txid, round, signature, randomness: hex.encode(quicknetRandomness(signature)),
    ticketHex: hex.encode(ticket), slot: 0, side, result, code, roll, stakeSats, payoutSats, edgeBps }
}

const receipt = signedReceipt('ab'.repeat(32), 'cd'.repeat(32))
const receiptPath = '/api/beacon/receipts/'
let directory: string
let server: ServerModule
let storage: StorageModule
let wallets: WalletModule

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'arcade-offline-receipt-'))
  process.env = { ...originalEnv, DATA_DIR: directory, BEACON_LANES: '', REQUIRE_EXISTING_WALLET: '0',
    ARK_SERVER_URL: descriptor.operatorUrl, ARK_SERVER_PUBLIC_URL: descriptor.operatorUrl,
    ADMIN_HOST: '0.0.0.0', ADMIN_BASIC_AUTH_B64: Buffer.from(adminUser + ':' + hashSync(adminPassword, 4)).toString('base64') }
  jest.isolateModules(() => {
    server = require('arkade-coinflip-server') as ServerModule
    storage = require('arkade-coinflip-server/dist/db.js') as StorageModule
    wallets = require('arkade-coinflip-server/dist/wallet.js') as WalletModule
  })
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
})

afterEach(() => {
  jest.restoreAllMocks()
  process.env = originalEnv
  rmSync(directory, { recursive: true, force: true })
})

function fakeWallet() {
  return { network: { name: 'regtest' }, dispose: jest.fn(async () => {}) } as unknown as Wallet
}

async function seedMain() {
  const db = await storage.openPrimaryDb()
  try {
    await db.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['private-main', 'main'])
    const repo = new server.SQLitePoolRepository(db.executor)
    await repo.beginBootstrap({ name: descriptor.name, initialNavSats: '100000', beacon: descriptor.beacon })
    const storedBeacon = { ...descriptor.beacon, privateToken: 'never expose this' }
    const storedDescriptor = { ...descriptor, beacon: storedBeacon, operatorSecret: 'never expose this' }
    await repo.finishBootstrap(storedDescriptor)
    await new server.SQLiteBeaconReceipts(db.executor).save([{ ...receipt, ...{ diagnosticKey: 'never expose this either' } }])
    const rows: Array<[string, string, number, number, unknown]> = [
      ['11'.repeat(32), '12'.repeat(32), 0, round, signedReceipt('13'.repeat(32), '12'.repeat(32))],
      ['22'.repeat(32), '23'.repeat(32), 0, round, signedReceipt('22'.repeat(32), '24'.repeat(32))],
      ['33'.repeat(32), '34'.repeat(32), 1, round, signedReceipt('33'.repeat(32), '34'.repeat(32))],
      ['44'.repeat(32), '45'.repeat(32), 0, round + 1, signedReceipt('44'.repeat(32), '45'.repeat(32))],
      ['55'.repeat(32), '56'.repeat(32), 0, round, signedReceipt('55'.repeat(32), '56'.repeat(32), 99)],
      ['66'.repeat(32), '67'.repeat(32), 0, round, { ...signedReceipt('66'.repeat(32), '67'.repeat(32)), signature: '00'.repeat(48) }],
      ['77'.repeat(32), '78'.repeat(32), 0, round, null],
    ]
    for (const [id, txid, slot, savedRound, payload] of rows) {
      await db.executor.run('INSERT INTO beacon_receipts VALUES(?,?,?,?,?)', [id, txid, slot, savedRound, JSON.stringify(payload)])
    }
    return rows.map(([id]) => id)
  } finally { db.close() }
}

async function seedGreen() {
  const db = storage.openLaneDb('green')
  try {
    await db.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['private-green', 'green'])
  } finally { db.close() }
}

async function waitForHealth(api: Runtime['api'], offline?: string) {
  const deadline = Date.now() + 2000
  for (;;) {
    const response = await request(api).get('/health').timeout({ deadline: 1000 })
    const healthy = response.status === 200 && (offline ? response.body.offline?.includes(offline) : !response.body.offline)
    if (healthy || Date.now() >= deadline) return response
    await delay(10)
  }
}

it('serves Elastic at both public paths and leaves old wallets closed when reading archived receipts', async () => {
  process.env.BEACON_LANES = 'north,green'
  Object.assign(wallets, { operatorUrl: 'https://mutinynet.arkade.sh/' })
  await seedMain()
  await seedGreen()
  const elastic = storage.openLaneDb('elastic')
  try {
    await elastic.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['fake', 'elastic'])
  } finally { elastic.close() }
  process.env.REQUIRE_EXISTING_WALLET = '1'
  const opened = jest.spyOn(wallets, 'openWallet').mockImplementation(async db => {
    expect(await db.get('SELECT public_key_hex FROM house_wallet')).toEqual({ public_key_hex: 'elastic' })
    return fakeWallet()
  })
  const runtime = await server.bootstrap()
  try {
    expect((await waitForHealth(runtime.api)).status).toBe(200)
    const { api, admin } = runtime
    for (const suffix of ['', '?proofHistory=true&drand=evmnet']) {
      expect((await request(api).get('/api/lanes' + suffix).expect(200)).body.lanes).toEqual(['elastic'])
    }
    await request(admin).get('/').auth(adminUser, adminPassword).expect(302).expect('location', '/lanes/elastic/')
    await request(admin).get('/api/lanes').auth(adminUser, adminPassword).expect({ lanes: ['elastic'] })
    expect(existsSync(join(directory, 'lanes', 'lane-paired'))).toBe(false)
    await request(admin).get('/lanes/north/').auth(adminUser, adminPassword).expect(404)
    for (const base of ['', '/lanes/elastic']) {
      await request(api).get(base + '/api/beacon').expect(200).expect({ status: 'unconfigured', descriptor: null, snapshot: null, recent: [] })
      await request(api).post(base + '/api/beacon/direct').send({}).expect(409)
    }
    for (const id of ['primary', 'green', 'north', 'direct', 'paired']) {
      await request(api).post('/lanes/' + id + '/api/beacon/direct').send({}).expect(404)
    }
    const archived = await request(api).get('/lanes/primary/api/beacon').expect(200)
    expect(archived.body).toEqual({ descriptor, snapshot: null, status: 'paused', recent: [], admissionPause: 'recovery-only' })
    for (const base of ['', '/lanes/primary']) {
      await request(api).get(base + receiptPath + receipt.orderTxid).expect(200)
        .expect({ receipt, receiptVault: descriptor, status: 'settled' })
    }
    await request(api).get('/lanes/north/api/beacon').expect(503)
    expect(existsSync(join(directory, 'lanes', 'lane-north'))).toBe(false)
    expect(opened).toHaveBeenCalledTimes(1)
  } finally { await runtime.stop() }
})

it('keeps old LP withdrawals separate from games and never treats the exit wallet as a healthy Elastic pool', async () => {
  Object.assign(wallets, { operatorUrl: 'https://mutinynet.arkade.sh' })
  const paired = storage.openLaneDb('paired')
  const pairDir = join(directory, 'lanes', 'lane-paired')
  try {
    await paired.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['fake', 'paired'])
  } finally { paired.close() }
  const journal = storage.openPeerJournals()
  try {
    const repo = new server.SQLitePoolRepository(journal.executor)
    await repo.beginBootstrap({})
    await repo.finishBootstrap({ ...descriptor, network: 'mutinynet', operatorUrl: wallets.operatorUrl,
      bootstrapTxid: 'ebfb0ca37e1f8ddeca23ec624c493ef37b78bd779f1d1887ffd2c36b086f39d8',
      beacon: { ...descriptor.beacon, admissionProof: 1, atomicLiquidity: 1, directAdmission: 1, pairedDirect: 1,
        fastSettlement: 1, drand: 'evmnet' } })
  } finally { journal.close() }
  copyFileSync(join(pairDir, 'peer.db'), join(pairDir, 'replacement.db'))
  copyFileSync(join(pairDir, 'peer.db'), join(pairDir, 'replacement-peer.db'))
  jest.spyOn(wallets, 'openWallet').mockResolvedValue(fakeWallet())
  const gate = jest.spyOn(server.BeaconService.prototype, 'setRetirement')
  const relay = jest.spyOn(server.BeaconService.prototype, 'directAdmission')
  const runtime = await server.bootstrap()
  try {
    const { api, admin } = runtime
    const base = '/lanes/paired/api'
    await request(api).get('/api/lanes').expect({ lanes: [] })
    await request(admin).get('/api/lanes').auth(adminUser, adminPassword).expect({ lanes: ['elastic', 'paired'] })
    await request(api).get('/lanes/paired/').expect(302).expect('location', '/')
    await request(api).get(base + '/network').expect(200)
    await request(api).get('/api/network').expect(503)
    await request(api).get('/health').expect(503)
    await request(api).get('/api/beacon').expect(503)
    await request(api).get(base + '/beacon').expect(200).expect(({ body }) =>
      expect(body).toMatchObject({ withdrawalsOnly: true, admissionPause: 'recovery-only', peer: { admissionPause: 'recovery-only' } }))
    await request(api).post(base + '/beacon/route').send({ stakeSats: 500, code: 1 }).expect(409)
    await request(api).post(base + '/beacon/direct').send({}).expect(409, { status: 'not-submitted' })
    await request(admin).post(base + '/admin/beacon/bootstrap').auth(adminUser, adminPassword).send({}).expect(404)
    expect(relay).not.toHaveBeenCalled()
    expect(gate).toHaveBeenCalledTimes(2)
    for (const [factory] of gate.mock.calls) {
      const fill = await factory!()
      expect(fill({ order: { kind: 'deposit' } } as never, [] as never)).toBe(false)
      expect(fill({ order: { kind: 'withdraw' } } as never, [] as never)).toBe(true)
    }
  } finally { await runtime.stop() }
})

it('never creates a replacement Elastic wallet or falls back to Main when Elastic is missing', async () => {
  Object.assign(wallets, { operatorUrl: 'https://mutinynet.arkade.sh' })
  await seedMain()
  process.env.REQUIRE_EXISTING_WALLET = '1'
  const opened = jest.spyOn(wallets, 'openWallet').mockResolvedValue(fakeWallet())
  const log = jest.spyOn(console, 'error').mockImplementation(() => {})
  const runtime = await server.bootstrap()
  try {
    await request(runtime.api).get('/api/beacon').expect(503)
    await request(runtime.api).get('/health').expect(503)
    await request(runtime.api).get(receiptPath + receipt.orderTxid).expect(200)
    expect(existsSync(join(directory, 'lanes', 'lane-paired'))).toBe(false)
    expect(opened).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalled()
  } finally { await runtime.stop() }
})

it('serves a saved receipt while the Main wallet is stalled and keeps funding routes offline', async () => {
  expect(verifyTableReceipt(receipt, descriptor.minHouseEdgeBps)).toBe(true)
  await seedMain()
  await seedGreen()
  let releaseMain!: () => void
  const mainWallet = fakeWallet()
  const main = new Promise<Wallet>(resolve => { releaseMain = () => resolve(mainWallet) })
  jest.spyOn(wallets, 'openWallet').mockImplementation(async db => {
    const saved = await db.get<{ public_key_hex: string }>('SELECT public_key_hex FROM house_wallet')
    return saved?.public_key_hex === 'main' ? main : fakeWallet()
  })
  const runtime = await server.bootstrap()
  try {
    await request(runtime.api).get(receiptPath + receipt.orderTxid.toUpperCase()).expect('Cache-Control', 'no-store')
      .expect(200, { status: 'settled', receipt, receiptVault: descriptor })
    await request(runtime.api).get(receiptPath + 'bad-id').expect(400)
    await request(runtime.api).get('/api/beacon').expect(503)
    await request(runtime.admin).get('/api/admin/beacon').auth(adminUser, adminPassword).expect(503)
    const greenOnly = await waitForHealth(runtime.api, 'primary')
    expect(greenOnly).toMatchObject({ status: 200, body: { status: 'ok', offline: ['primary'] } })
    await request(runtime.api).get('/lanes/green/api/beacon').expect(200)
    await request(runtime.api).get('/lanes/green' + receiptPath + receipt.orderTxid).expect(200, { status: 'pending' })
    releaseMain()
    expect(await waitForHealth(runtime.api)).toMatchObject({ status: 200, body: { status: 'ok' } })
    await request(runtime.api).get(receiptPath + receipt.orderTxid).expect(200).expect(response => {
      expect(response.body.receipt.orderTxid).toBe(receipt.orderTxid)
    })
  } finally {
    releaseMain()
    await runtime.stop()
  }
  await request(runtime.api).get(receiptPath + receipt.orderTxid).expect(503)
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it.each(['wallet', 'holds'])('keeps saved receipts reachable while %s startup is stalled without enabling wallet work', async stage => {
  await seedMain()
  const wallet = fakeWallet()
  let release!: () => void
  let entered!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  const waiting = new Promise<void>(resolve => { entered = resolve })
  jest.spyOn(wallets, 'openWallet').mockImplementation(async () => {
    if (stage === 'wallet') { entered(); await pause }
    return wallet
  })
  const restore = server.PoolService.prototype.restoreStartupHolds
  jest.spyOn(server.PoolService.prototype, 'restoreStartupHolds').mockImplementation(async function (this: InstanceType<ServerModule['PoolService']>) {
    if (stage === 'holds') { entered(); await pause }
    await restore.call(this)
  })
  const keeper = jest.spyOn(server.BeaconService.prototype, 'start').mockImplementation(() => {})
  const runtime = await server.bootstrap()
  runtime.start()
  try {
    await waiting
    const liveness = await request(runtime.api).get('/live').expect('Cache-Control', 'no-store').expect(204)
    const blocked = await request(runtime.api).get('/health').expect(503, { status: 'unavailable' })
    expect(liveness.headers['x-coinflip-build']).toBe(blocked.headers['x-coinflip-build'])
    await request(runtime.api).get(receiptPath + receipt.orderTxid).expect(200, {
      status: 'settled', receipt, receiptVault: descriptor,
    })
    await request(runtime.api).get('/api/network').expect(503)
    await request(runtime.api).get('/api/beacon').expect(503)
    await request(runtime.admin).get('/api/admin/beacon').expect(401)
    await request(runtime.admin).post('/api/wallet/settle').auth(adminUser, adminPassword).send({}).expect(503)
    expect(keeper).not.toHaveBeenCalled()
    expect(globalThis.fetch).not.toHaveBeenCalled()
    release()
    expect((await waitForHealth(runtime.api)).status).toBe(200)
    await request(runtime.api).get('/live').expect(204)
    expect(keeper).toHaveBeenCalledTimes(1)
    const stop = runtime.stop()
    await request(runtime.api).get('/live').expect(503)
    await request(runtime.api).get('/health').expect(503)
    await stop
  } finally { release(); await runtime.stop() }
})

it('serves only valid rows during wallet retry backoff', async () => {
  const invalid = await seedMain()
  let failed!: () => void
  const firstFailure = new Promise<void>(resolve => { failed = resolve })
  jest.spyOn(console, 'error').mockImplementation(failed)
  const openWallet = jest.spyOn(wallets, 'openWallet').mockRejectedValue(new Error('Operator wallet unavailable'))
  const runtime = await server.bootstrap()
  try {
    await firstFailure
    await request(runtime.api).get('/health').expect(503)
    await request(runtime.api).get(receiptPath + receipt.orderTxid).expect('Cache-Control', 'no-store')
      .expect(200, { status: 'settled', receipt, receiptVault: descriptor })
    for (const id of invalid) {
      await request(runtime.api).get(receiptPath + id).expect('Cache-Control', 'no-store').expect(503)
    }
    expect(globalThis.fetch).not.toHaveBeenCalled()
    await request(runtime.api).get(receiptPath + 'ff'.repeat(32)).expect('Cache-Control', 'no-store').expect(503)
    const calls = jest.mocked(globalThis.fetch).mock.calls
    expect(calls.length).toBeGreaterThan(0)
    for (const [url, options] of calls) {
      expect(new URL(String(url)).origin).toBe(descriptor.operatorUrl)
      expect(options?.method ?? 'GET').toBe('GET')
    }
    expect(openWallet).toHaveBeenCalledTimes(1)
  } finally { await runtime.stop() }
})

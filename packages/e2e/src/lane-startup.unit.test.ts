import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { hashSync } from 'bcryptjs'
import request from 'supertest'
import type { Wallet } from '@arkade-os/sdk'
import type { PoolGameDescriptor } from 'arkade-coinflip'
import type { FlipReceipt } from 'arkade-coinflip/dist/beacon-vault.js'
import { createProcessShutdown } from 'arkade-coinflip-server/dist/shutdown.js'
import type { PoolAdapter } from 'arkade-coinflip-server/dist/pool/adapter.js'

type ServerModule = typeof import('arkade-coinflip-server')
type StorageModule = typeof import('arkade-coinflip-server/dist/db.js')
type WalletModule = typeof import('arkade-coinflip-server/dist/wallet.js')
type Runtime = Awaited<ReturnType<ServerModule['bootstrap']>>

const originalEnv = process.env
const adminUser = 'operator'
const adminPassword = 'test-password'
const network = { network: 'regtest', operatorUrl: 'http://operator.invalid', esploraUrl: null }
const green = '/lanes/green'
let directory: string
let server: ServerModule
let storage: StorageModule
let wallets: WalletModule
let vault: typeof import('arkade-coinflip/dist/beacon-vault.js')
let adapter: typeof import('arkade-coinflip-server/dist/pool/adapter.js')
let sdk: typeof import('@arkade-os/sdk')

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'arcade-startup-'))
  process.env = { ...originalEnv, DATA_DIR: directory, BEACON_LANES: '', REQUIRE_EXISTING_WALLET: '1',
    ARK_SERVER_URL: network.operatorUrl, ARK_SERVER_PUBLIC_URL: network.operatorUrl, ESPLORA_PUBLIC_URL: '', ESPLORA_URL: '',
    ADMIN_HOST: '0.0.0.0', ADMIN_BASIC_AUTH_B64: Buffer.from(adminUser + ':' + hashSync(adminPassword, 4)).toString('base64') }
  jest.isolateModules(() => {
    server = require('arkade-coinflip-server') as ServerModule
    storage = require('arkade-coinflip-server/dist/db.js') as StorageModule
    wallets = require('arkade-coinflip-server/dist/wallet.js') as WalletModule
    vault = require('arkade-coinflip/dist/beacon-vault.js')
    adapter = require('arkade-coinflip-server/dist/pool/adapter.js')
    sdk = require('@arkade-os/sdk')
  })
  jest.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  jest.restoreAllMocks()
  process.env = originalEnv
  rmSync(directory, { recursive: true, force: true })
})

function fakeWallet() {
  const dispose = jest.fn(async () => {})
  return { wallet: { network: { name: network.network }, dispose } as unknown as Wallet, dispose }
}

async function seedGreen() {
  const lane = storage.openLaneDb('green')
  try {
    await lane.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['old-key', 'old-public-key'])
    await lane.executor.run('INSERT INTO beacon_receipts VALUES(?,?,?,?,?)', ['saved-order', 'saved-tx', 0, 1, '{}'])
  } finally { lane.close() }
}

async function readWhenReady(api: Runtime['api'], path: string) {
  const deadline = Date.now() + 2000
  while (true) {
    const response = await request(api).get(path).timeout({ deadline: 1000 })
    if (response.status !== 503 || Date.now() >= deadline) return response
    await delay(10)
  }
}

const fundedHead = { txid: '23'.repeat(32), vout: 0, round: 34757129 }
const settledReceipt: FlipReceipt = {
  round: fundedHead.round, slot: 0, txid: '77'.repeat(32), orderTxid: 'aa'.repeat(32),
  signature: '89'.repeat(48), randomness: 'ab'.repeat(32), stakeSats: 1000, payoutSats: 1980,
  side: 'tails', result: 'tails', code: 1, roll: 63, ticketHex: '10'.repeat(58), edgeBps: 100,
}
const vaultTerms = { depositFeeBps: 50, withdrawalFeeBps: 75, games: 2 as const, admissionProof: 1 as const }
const fundedVault: PoolGameDescriptor = {
  version: 1, name: 'Main vault', ...network, controlAssetId: 'ab'.repeat(32) + '0000',
  shareAssetId: 'ab'.repeat(32) + '0100', operatorPubkey: '33'.repeat(32), operatorPayoutPkScript: '5120' + '44'.repeat(32),
  bootstrapTxid: '55'.repeat(32), operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000, checkpointPsbts: ['', ''],
  beacon: vaultTerms,
}

function deferred() {
  let resolve!: () => void
  const pending = new Promise<void>(done => { resolve = done })
  return { pending, resolve }
}

async function seedShutdownLanes() {
  process.env.REQUIRE_EXISTING_WALLET = '0'
  delete process.env.BEACON_EXECUTOR_URL
  delete process.env.BEACON_EXECUTOR_ADMIN_URL
  const mainWallet = fakeWallet()
  const greenWallet = fakeWallet()
  const primary = await storage.openPrimaryDb()
  try {
    await primary.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['key', 'main'])
    const repository = new server.SQLitePoolRepository(primary.executor)
    await repository.beginBootstrap({ name: fundedVault.name, initialNavSats: '100000', beacon: vaultTerms })
    await repository.finishBootstrap(fundedVault)
  } finally { primary.close() }
  await seedGreen()
  jest.spyOn(wallets, 'openWallet').mockImplementation(async db => {
    const saved = await db.get<{ public_key_hex: string }>('SELECT public_key_hex FROM house_wallet')
    return saved?.public_key_hex === 'main' ? mainWallet.wallet : greenWallet.wallet
  })
  jest.spyOn(server.PoolService.prototype, 'maintain').mockResolvedValue()
  jest.spyOn(sdk.arkade.Arkade, 'connect').mockResolvedValue({} as Awaited<ReturnType<typeof sdk.arkade.Arkade.connect>>)
  const bootstrap = jest.fn<ReturnType<PoolAdapter['bootstrap']>, Parameters<PoolAdapter['bootstrap']>>(
    async (_request, persistence) => {
      persistence.assertProofCurrent?.(Date.now())
      throw new Error('Unexpected genesis submission')
    },
  )
  const makePoolAdapter = adapter.makePoolAdapter
  jest.spyOn(adapter, 'makePoolAdapter').mockImplementation(wallet => ({
    ...makePoolAdapter(wallet),
    read: async () => undefined,
    bootstrap,
  }))
  const step = jest.spyOn(vault, 'executeBeaconStep').mockResolvedValue({ action: 'waiting' })
  return { mainWallet, greenWallet, step, bootstrap }
}

it.each(['unsupported-proof', 'settled'] as const)('saves a late %s after shutdown starts and restores it from SQLite', async outcome => {
  const { mainWallet, step, bootstrap } = await seedShutdownLanes()
  const entered = deferred()
  const reply = deferred()
  let observedAt = 0
  step.mockImplementationOnce(async (_client, descriptor, options) => {
    expect(descriptor.controlAssetId).toBe(fundedVault.controlAssetId)
    entered.resolve()
    await reply.pending
    if (outcome === 'settled') return { action: 'settled', receipts: [settledReceipt] }
    observedAt = Date.now()
    options?.onSettlement?.({ ...fundedHead, outcome, issue: outcome })
    return { action: 'waiting' }
  })
  const runtime = await server.bootstrap()
  let shutdown: Promise<void> | undefined, firstInstance: string
  try {
    expect((await readWhenReady(runtime.api, '/api/beacon')).status).toBe(200)
    const registry = await request(runtime.api).get('/api/lanes?proofHistory=true').expect(200)
    firstInstance = registry.headers['x-coinflip-instance']
    expect(firstInstance).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    expect((await request(runtime.api).get('/api/lanes')).headers['x-coinflip-instance']).toBe(firstInstance)
    const live = await request(runtime.api).get('/live').expect(204)
    expect(registry.headers['x-coinflip-build']).toBe(live.headers['x-coinflip-build'])
    runtime.start()
    await entered.pending
    let completed = 0
    shutdown = Promise.all([runtime.stop().then(() => completed++), runtime.stop().then(() => completed++)])
      .then(() => undefined)
    await delay(0)
    expect(completed).toBe(0)
    expect(mainWallet.dispose).not.toHaveBeenCalled()
    reply.resolve()
    await shutdown
    expect(completed).toBe(2)
    expect(mainWallet.dispose).toHaveBeenCalledTimes(1)
  } finally {
    reply.resolve()
    await (shutdown ?? runtime.stop())
  }
  const restarted = await server.bootstrap()
  try {
    expect((await readWhenReady(restarted.api, '/api/beacon')).status).toBe(200)
    expect((await readWhenReady(restarted.api, green + '/api/network')).status).toBe(200)
    const after = await request(restarted.api).get('/api/lanes?proofHistory=true').expect(200)
    expect(after.headers['x-coinflip-instance']).toBeDefined()
    expect(after.headers['x-coinflip-instance']).not.toBe(firstInstance)
    if (outcome === 'settled') {
      await request(restarted.api).get('/api/beacon/receipts/' + settledReceipt.orderTxid)
        .expect(200, { status: 'settled', receipt: settledReceipt })
    } else {
      const { txid, round } = fundedHead
      await request(restarted.api).get('/api/beacon').expect(200).expect(({ body }) =>
        expect(body).toMatchObject({ admissionPause: 'unsupported-proof', rejectedBatch: { txid, round } }))
      await request(restarted.api).get('/api/lanes?proofHistory=true').expect(200).expect(({ body }) => {
        expect(body.proofHistory).toMatchObject({ complete: true, rejectedBatches: 1 })
        expect(body.proofHistory.lastRejectedAtMs).toBeGreaterThanOrEqual(observedAt)
      })
      const evmnetHistory = await request(restarted.api).get('/api/lanes?proofHistory=true&drand=evmnet').expect(200)
      expect(evmnetHistory.body.proofHistory).toEqual({ complete: true, rejectedBatches: 0, lastRejectedAtMs: 0, drand: 'evmnet' })
      const quicknetHistory = await request(restarted.api).get('/api/lanes?proofHistory=true&drand=quicknet').expect(200)
      expect(quicknetHistory.body.proofHistory).toMatchObject({ complete: true, rejectedBatches: 1, drand: 'quicknet' })
      expect(quicknetHistory.body.proofHistory.lastRejectedAtMs).toBeGreaterThanOrEqual(observedAt)
      const disk = await storage.openPrimaryDb()
      try {
        const receipts = new server.SQLiteBeaconReceipts(disk.executor)
        const attempts = await receipts.settlementAttempts(fundedHead)
        expect(attempts).toMatchObject({ ...fundedHead, count: 1, outcome })
        expect(attempts!.firstAt).toBeGreaterThanOrEqual(Math.floor(observedAt / 1000))
      } finally { disk.close() }
      await request(restarted.admin).post(green + '/api/admin/beacon/bootstrap').auth(adminUser, adminPassword)
        .send({ name: 'Green vault', initialNavSats: '100000', beacon: vaultTerms, quicknetCheck: 'dd'.repeat(32) + ':0' })
        .expect(503).expect(({ body }) => expect(body.error).toContain('A rejected Quicknet batch still needs verified settlement'))
      expect(bootstrap).toHaveBeenCalledTimes(1)
    }
  } finally { await restarted.stop() }
}, 10_000)

it('provisions an independent Elastic wallet only from the admin console and reopens its four journals', async () => {
  jest.replaceProperty(wallets, 'operatorUrl', 'https://mutinynet.arkade.sh')
  process.env.REQUIRE_EXISTING_WALLET = '0'
  const connect = jest.spyOn(wallets, 'openWallet').mockImplementation(async db => {
    await db.run('INSERT OR IGNORE INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['key', 'elastic'])
    return fakeWallet().wallet
  })
  const path = '/lanes/elastic/api/admin/provision'
  const runtime = await server.bootstrap()
  try {
    await request(runtime.api).get('/api/beacon').expect(503)
    await request(runtime.api).get('/api/lanes').expect(200, { lanes: [] })
    await request(runtime.admin).get('/api/lanes').auth(adminUser, adminPassword).expect(200, { lanes: ['elastic'] })
    await request(runtime.admin).get('/lanes/elastic/api/admin/beacon').auth(adminUser, adminPassword)
      .expect(200, { status: 'unprovisioned', canCreate: true })
    expect(connect).not.toHaveBeenCalled()
    const body = { confirm: 'elastic' }
    await request(runtime.admin).post(path).send(body).expect(401)
    await request(runtime.admin).post(path).auth(adminUser, adminPassword).send({}).expect(409)
    expect(storage.canProvisionElastic()).toBe(true)
    await request(runtime.admin).post(path).auth(adminUser, adminPassword).send(body).expect(201)
    await request(runtime.admin).post(path).auth(adminUser, adminPassword).send(body).expect(409)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(storage.canProvisionElastic()).toBe(false)
    expect(existsSync(join(directory, 'lanes', 'lane-paired'))).toBe(false)
    for (let index = 0; index < 4; index++) expect(existsSync(join(directory, 'lanes', 'lane-elastic', 'game-' + index + '.db'))).toBe(true)
    const repo = new server.SQLitePoolRepository(connect.mock.calls[0][0])
    await repo.saveScalePolicy([false, true, true, true])
    await expect(repo.saveScalePolicy([true])).rejects.toThrow('Invalid vault targets')
  } finally { await runtime.stop() }
  const restarted = await server.bootstrap()
  try {
    expect((await readWhenReady(restarted.api, '/lanes/elastic/api/network')).status).toBe(200)
    await request(restarted.api).get('/api/lanes').expect(200, { lanes: ['elastic'] })
    await request(restarted.api).get('/api/beacon').expect(200)
    const db = storage.openLaneDb('elastic', false)
    try {
      const repo = new server.SQLitePoolRepository(db.executor)
      expect(await repo.readScalePolicy()).toEqual([false, true, true, true])
      await repo.saveScalePolicy(undefined)
      expect(await repo.readScalePolicy()).toBeUndefined()
    } finally { db.close() }
  } finally { await restarted.stop() }
})

it('preserves a fresh database if stopped before the first wallet connects', async () => {
  process.env.REQUIRE_EXISTING_WALLET = '0'
  const create = jest.spyOn(sdk.Wallet, 'create').mockResolvedValue(fakeWallet().wallet)
  const runtime = await server.bootstrap()
  await runtime.stop()
  expect(create).not.toHaveBeenCalled()
  process.env.REQUIRE_EXISTING_WALLET = '1'
  const reopened = await storage.openPrimaryDb()
  try {
    expect(await reopened.executor.get('SELECT count(*) AS wallets FROM house_wallet')).toEqual({ wallets: 1 })
  } finally { reopened.close() }
})

it.each(['opening', 'disposal'])('bounds process exit during a stalled secondary wallet %s without early store closure', async phase => {
  const { mainWallet, greenWallet } = await seedShutdownLanes()
  const entered = deferred(), release = deferred()
  const open = jest.mocked(wallets.openWallet)
  const connect = open.getMockImplementation()!
  let secondary: Parameters<typeof wallets.openWallet>[0] | undefined
  open.mockImplementation(async db => {
    const wallet = await connect(db)
    if (wallet === greenWallet.wallet) {
      secondary = db
      entered.resolve()
      if (phase === 'opening') await release.pending
    }
    return wallet
  })
  if (phase === 'disposal') greenWallet.dispose.mockImplementation(() => release.pending)
  const restore = jest.spyOn(server.PoolService.prototype, 'restoreStartupHolds')
  const runtime = await server.bootstrap()
  const exit = jest.fn()
  const stop = jest.fn(() => runtime.stop())
  const shutdown = createProcessShutdown(stop, exit)
  try {
    await entered.pending
    expect((await readWhenReady(runtime.api, '/api/beacon')).status).toBe(200)
    if (phase === 'disposal') expect((await readWhenReady(runtime.api, green + '/api/network')).status).toBe(200)
    jest.useFakeTimers()
    const first = shutdown()
    await shutdown()
    await jest.advanceTimersByTimeAsync(7999)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(mainWallet.dispose).toHaveBeenCalledTimes(1)
    expect(exit).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(exit).toHaveBeenCalledWith(1)
    await first
    expect(await secondary!.get('SELECT receipt_json FROM beacon_receipts')).toEqual({ receipt_json: '{}' })
    release.resolve()
    await runtime.stop()
    expect(restore).toHaveBeenCalledTimes(phase === 'opening' ? 1 : 2)
    expect(greenWallet.dispose).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(2)
    expect(exit).toHaveBeenCalledTimes(1)
  } finally {
    release.resolve()
    jest.useRealTimers()
    await runtime.stop()
  }
}, 10_000)

it('ends cleanly after all work finishes and reports an explicit stop failure once', async () => {
  for (const code of [0, 1]) {
    const exit = jest.fn()
    const shutdown = createProcessShutdown(async () => { if (code) throw new Error('dispose failed') }, exit)
    await shutdown()
    await shutdown()
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(code)
  }
})

it('finishes an operator settlement after the HTTP client disconnects before closing the wallet', async () => {
  const { mainWallet, greenWallet } = await seedShutdownLanes()
  const entered = deferred(), release = deferred()
  const settle = jest.fn(async () => { entered.resolve(); await release.pending; return '23'.repeat(32) })
  Object.assign(mainWallet.wallet, { getBalance: async () => ({ boarding: { confirmed: 500 } }), settle })
  const runtime = await server.bootstrap()
  const listener = runtime.admin.listen(0, '127.0.0.1')
  let shutdown: Promise<void> | undefined
  try {
    expect((await readWhenReady(runtime.api, '/api/beacon')).status).toBe(200)
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('Missing test port')
    const controller = new AbortController()
    const result = fetch('http://127.0.0.1:' + address.port + '/api/wallet/settle', {
      method: 'POST', signal: controller.signal, body: '{}',
      headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(adminUser + ':' + adminPassword).toString('base64') },
    }).catch(() => undefined)
    await entered.pending
    controller.abort()
    await result
    await new Promise<void>(resolve => listener.close(() => resolve()))
    shutdown = runtime.stop()
    await delay(10)
    expect(greenWallet.dispose).toHaveBeenCalledTimes(1)
    expect(mainWallet.dispose).not.toHaveBeenCalled()
    await request(runtime.api).get('/health').expect(503)
    await request(runtime.admin).post('/api/wallet/settle').auth(adminUser, adminPassword).send({}).expect(503)
    expect(settle).toHaveBeenCalledTimes(1)
    release.resolve()
    await shutdown
    expect(mainWallet.dispose).toHaveBeenCalledTimes(1)
  } finally {
    release.resolve()
    if (listener.listening) listener.close()
    await (shutdown ?? runtime.stop())
  }
}, 10_000)

it('closes a healthy lane promptly and bounds shutdown while another keeper never settles', async () => {
  const { mainWallet, greenWallet, step } = await seedShutdownLanes()
  const entered = deferred()
  step.mockImplementationOnce(() => {
    entered.resolve()
    return new Promise(() => {})
  })
  const runtime = await server.bootstrap()
  try {
    expect((await readWhenReady(runtime.api, '/api/beacon')).status).toBe(200)
    expect((await readWhenReady(runtime.api, green + '/api/beacon')).status).toBe(200)
    jest.useFakeTimers()
    runtime.start()
    await entered.pending
    let completed = 0
    const shutdown = Promise.all([runtime.stop().then(() => completed++), runtime.stop().then(() => completed++)])
    await jest.advanceTimersByTimeAsync(0)
    expect(greenWallet.dispose).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(4999)
    expect(mainWallet.dispose).not.toHaveBeenCalled()
    expect(completed).toBe(0)
    await jest.advanceTimersByTimeAsync(1)
    await shutdown
    expect(completed).toBe(2)
    expect(mainWallet.dispose).toHaveBeenCalledTimes(1)
    expect(greenWallet.dispose).toHaveBeenCalledTimes(1)
    expect(step).toHaveBeenCalledTimes(1)
  } finally {
    await jest.advanceTimersByTimeAsync(5000)
    jest.useRealTimers()
    await runtime.stop()
  }
}, 10_000)

it('restores a rejected batch before wallet connection and preserves its proof cutoff after settlement', async () => {
  process.env.REQUIRE_EXISTING_WALLET = '0'
  await seedGreen()
  const primary = await storage.openPrimaryDb()
  const controlAssetId = 'ab'.repeat(32) + '0000'
  try {
    await primary.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['key', 'offline'])
    await primary.executor.run("INSERT INTO arcade_bootstrap(id,status,request_json,descriptor_json,created_at) VALUES(1,'ready','{}',?,1)",
      [JSON.stringify({ controlAssetId, beacon: { games: 2 } })])
    const receipts = new server.SQLiteBeaconReceipts(primary.executor)
    await receipts.setAdmissionHeld(controlAssetId, true, { txid: '23'.repeat(32), round: 34757129 })
  } finally { primary.close() }
  jest.spyOn(wallets, 'openWallet').mockImplementation(async db => {
    const saved = await db.get<{ public_key_hex: string }>('SELECT public_key_hex FROM house_wallet')
    if (saved?.public_key_hex === 'offline') throw new Error('Main wallet offline')
    return fakeWallet().wallet
  })
  let cutoff = 0
  for (const rejectedBatches of [1, 0]) {
    const runtime = await server.bootstrap()
    try {
      expect(await readWhenReady(runtime.api, green + '/api/network')).toMatchObject({ status: 200, body: network })
      const { body } = await request(runtime.api).get('/api/lanes?proofHistory=true').expect(200)
      expect(body.proofHistory).toMatchObject({ complete: true, rejectedBatches })
      if (rejectedBatches) {
        cutoff = body.proofHistory.lastRejectedAtMs
        expect(cutoff).toBeGreaterThan(0)
      } else expect(body.proofHistory.lastRejectedAtMs).toBe(cutoff)
    } finally { await runtime.stop() }
    if (rejectedBatches) {
      const storageAgain = await storage.openPrimaryDb()
      try { await new server.SQLiteBeaconReceipts(storageAgain.executor).setAdmissionHeld(controlAssetId, true) }
      finally { storageAgain.close() }
    }
  }
})

it.each([false, true])('restores the latest admission rejection cutoff from the lane hold (saved=%s)', async saved => {
  process.env.REQUIRE_EXISTING_WALLET = '0'
  const controlAssetId = 'ab'.repeat(32) + '0000'
  const rejectedAt = Date.now() - 15_000
  const primary = await storage.openPrimaryDb()
  try {
    await primary.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['key', 'main'])
    await primary.executor.run("INSERT INTO arcade_bootstrap(id,status,request_json,descriptor_json,created_at) VALUES(1,'ready','{}',?,1)",
      [JSON.stringify({ controlAssetId, beacon: { games: 2, admissionProof: 1 } })])
    await primary.executor.run('INSERT INTO beacon_admission_holds(control_asset,rejected_at_ms) VALUES(?,?)', [controlAssetId, rejectedAt])
    if (saved) await new server.SQLiteBeaconReceipts(primary.executor).recordRejection(rejectedAt - 1000)
  } finally { primary.close() }
  await seedGreen()
  jest.spyOn(wallets, 'openWallet').mockImplementation(async () => fakeWallet().wallet)
  const runtime = await server.bootstrap()
  try {
    expect(await readWhenReady(runtime.api, '/api/beacon')).toMatchObject({ status: 200, body: { admissionRejectedAt: rejectedAt } })
    expect(await readWhenReady(runtime.api, green + '/api/network')).toMatchObject({ status: 200, body: network })
    const { body } = await request(runtime.api).get('/api/lanes?proofHistory=true').expect(200)
    expect(body.proofHistory).toMatchObject({ complete: true, rejectedBatches: 0 })
    expect(body.proofHistory.lastRejectedAtMs).toBeGreaterThanOrEqual(rejectedAt)
  } finally { await runtime.stop() }
})

it.each([
  ['transaction ID', ['bad-transaction', 34757129, null], false, 'bad-transaction'],
  ['round', ['23'.repeat(32), 0, null], false, undefined],
  ['admission timestamp', [null, null, 'bad-admission-cutoff'], false, 'bad-admission-cutoff'],
  ['history timestamp', [null, null, 1000], true, 'bad-shared-cutoff'],
] as const)('keeps new funding fenced when a lane has an invalid %s and serves the healthy sibling', async (_field, fields, badHistory, secret) => {
  process.env.REQUIRE_EXISTING_WALLET = '0'
  const controlAssetId = 'ab'.repeat(32) + '0000'
  const primary = await storage.openPrimaryDb()
  try {
    await primary.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['key', 'main'])
    await primary.executor.run("INSERT INTO arcade_bootstrap(id,status,request_json,descriptor_json,created_at) VALUES(1,'ready','{}',?,1)",
      [JSON.stringify({ controlAssetId, beacon: { games: 2, admissionProof: 1 } })])
    await primary.executor.run('INSERT INTO beacon_admission_holds(control_asset,rejected_txid,rejected_round,rejected_at_ms) VALUES(?,?,?,?)', [controlAssetId, ...fields])
    await primary.executor.run('INSERT INTO beacon_last_rejection(slot,at_ms) VALUES(1,?)', [badHistory ? secret : 1000])
  } finally { primary.close() }
  await seedGreen()
  jest.spyOn(wallets, 'openWallet').mockImplementation(async () => fakeWallet().wallet)
  const runtime = await server.bootstrap()
  try {
    const primaryResponse = await readWhenReady(runtime.api, '/api/beacon')
    expect(primaryResponse).toMatchObject({ status: 200, body: { admissionPause: expect.any(String) } })
    expect(primaryResponse.body.rejectedBatch).toBeUndefined()
    expect(await readWhenReady(runtime.api, green + '/api/network')).toMatchObject({ status: 200, body: network })
    await request(runtime.api).get(green + '/api/beacon').expect(200, {
      status: 'unconfigured', descriptor: null, snapshot: null, recent: [],
    })
    const history = await request(runtime.api).get('/api/lanes?proofHistory=true').expect(200)
    expect(history.body.proofHistory.complete).toBe(false)
    if (secret) expect(primaryResponse.text + history.text).not.toContain(secret)
  } finally { await runtime.stop() }
})

it('keeps vault recovery online when a saved operator check cannot be restored', async () => {
  await seedShutdownLanes()
  const main = await storage.openPrimaryDb()
  try {
    await main.executor.run("INSERT INTO beacon_operator_check VALUES(1, 'incomplete', 'check', '{}')")
  } finally { main.close() }
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {})
  const runtime = await server.bootstrap()
  try {
    expect((await readWhenReady(runtime.api, '/api/beacon')).status).toBe(200)
    expect(await readWhenReady(runtime.api, green + '/api/network')).toMatchObject({ status: 200, body: network })
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Cannot restore beacon check'))
    await request(runtime.admin).get('/api/admin/quicknet').expect(401)
    await request(runtime.admin).post('/api/admin/quicknet').send({}).expect(401)
    await request(runtime.admin).get('/api/admin/quicknet').auth(adminUser, adminPassword).expect(503)
    await request(runtime.api).post('/api/admin/quicknet').send({}).expect(404)
  } finally { await runtime.stop() }
})

it('retries a transient proof history read while both lanes serve their wallets', async () => {
  process.env.REQUIRE_EXISTING_WALLET = '0'
  const primary = await storage.openPrimaryDb()
  const cutoff = Date.now() - 10_000
  try {
    await primary.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['key', 'main'])
    await new server.SQLiteBeaconReceipts(primary.executor).recordRejection(cutoff)
  } finally { primary.close() }
  await seedGreen()
  jest.spyOn(server.SQLiteBeaconReceipts.prototype, 'lastRejection').mockRejectedValueOnce(new Error('Transient read failure'))
  jest.spyOn(wallets, 'openWallet').mockImplementation(async () => fakeWallet().wallet)
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'performance'] })
  const runtime = await server.bootstrap()
  try {
    expect(await readWhenReady(runtime.api, '/api/network')).toMatchObject({ status: 200, body: network })
    expect(await readWhenReady(runtime.api, green + '/api/network')).toMatchObject({ status: 200, body: network })
    const history = () => request(runtime.api).get('/api/lanes?proofHistory=true').expect(200)
    expect((await history()).body.proofHistory.complete).toBe(false)
    await jest.advanceTimersByTimeAsync(5000)
    expect((await history()).body.proofHistory).toEqual({ complete: true, rejectedBatches: 0, lastRejectedAtMs: cutoff })
  } finally {
    await runtime.stop()
    jest.useRealTimers()
  }
})

it('serves a discovered pool when the required Main database is missing and reopens its saved wallet on restart', async () => {
  await seedGreen()
  const opened = jest.spyOn(wallets, 'openWallet').mockImplementation(async db => {
    expect(await db.get('SELECT public_key_hex FROM house_wallet')).toEqual({ public_key_hex: 'old-public-key' })
    expect(await db.get('SELECT receipt_json FROM beacon_receipts')).toEqual({ receipt_json: '{}' })
    return fakeWallet().wallet
  })
  for (let boot = 1; boot <= 2; boot++) {
    if (boot === 2) {
      process.env.REQUIRE_EXISTING_WALLET = '0'
      process.env.BEACON_LANES = 'fresh'
    }
    const runtime = await server.bootstrap()
    runtime.start()
    try {
      const offline = boot === 1 ? ['primary'] : ['primary', 'fresh']
      const lanes = boot === 1 ? ['primary', 'green'] : ['primary', 'fresh', 'green']
      expect(await readWhenReady(runtime.api, green + '/api/network')).toMatchObject({ status: 200, body: network })
      await request(runtime.api).get('/health').expect(200, { status: 'ok', offline })
      await request(runtime.api).get('/api/lanes').expect(200, { lanes })
      await request(runtime.api).get('/api/lanes?proofHistory=true').expect(200).expect(({ body }) =>
        expect(body.proofHistory.complete).toBe(false))
      await request(runtime.api).get('/api/network').expect(200, network)
      await request(runtime.api).get('/api/beacon').expect('Cache-Control', 'no-store').expect(503)
      await request(runtime.api).get(green + '/api/beacon').expect(200, {
        status: 'unconfigured', descriptor: null, snapshot: null, recent: [],
      })
      await request(runtime.api).get('/lanes/unknown/api/beacon').expect(404)
      await request(runtime.api).get(green + '/api/admin/beacon').expect(404)
      await request(runtime.admin).get(green + '/api/admin/beacon').expect(401)
      await request(runtime.admin).get(green + '/api/admin/beacon').auth(adminUser, adminPassword).expect(200)
      expect(existsSync(join(directory, 'coinflip.db'))).toBe(false)
      expect(existsSync(join(directory, 'lanes', 'lane-fresh'))).toBe(false)
      expect(opened).toHaveBeenCalledTimes(boot)
    } finally { await runtime.stop() }
  }
})

it.each([false, true])('isolates an unresolved Main wallet and safely handles its completion (stopping=%s)', async stopping => {
  process.env.REQUIRE_EXISTING_WALLET = '0'
  const primary = await storage.openPrimaryDb()
  try {
    await primary.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['main-key', 'main-public-key'])
  } finally { primary.close() }
  await seedGreen()
  const primaryWallet = fakeWallet()
  const greenWallet = fakeWallet()
  let release!: () => void
  const waitForWallet = new Promise<Wallet>(resolve => { release = () => resolve(primaryWallet.wallet) })
  jest.spyOn(wallets, 'openWallet').mockImplementation(async db => {
    const saved = await db.get<{ public_key_hex: string }>('SELECT public_key_hex FROM house_wallet')
    return saved?.public_key_hex === 'old-public-key' ? greenWallet.wallet : waitForWallet
  })
  const start = jest.spyOn(server.BeaconService.prototype, 'start')
  const boot = server.bootstrap()
  const deadline = new AbortController()
  let runtime: Runtime | undefined
  let shutdown: Promise<void> | undefined
  try {
    runtime = await Promise.race([
      boot,
      delay(2000, undefined, { signal: deadline.signal }).then(() => { throw new Error('Main wallet blocked application startup') }),
    ])
    runtime.start()
    runtime.start()
    expect(await readWhenReady(runtime.api, green + '/api/beacon')).toMatchObject({ status: 200 })
    await request(runtime.api).get('/api/beacon').expect(503)
    expect(start).toHaveBeenCalledTimes(1)
    if (stopping) {
      shutdown = runtime.stop()
      release()
      await shutdown
      expect(start).toHaveBeenCalledTimes(1)
      expect(primaryWallet.dispose).toHaveBeenCalledTimes(1)
      expect(greenWallet.dispose).toHaveBeenCalledTimes(1)
    } else {
      release()
      expect(await readWhenReady(runtime.api, '/api/beacon')).toMatchObject({ status: 200 })
      expect(start).toHaveBeenCalledTimes(2)
    }
  } finally {
    deadline.abort()
    release()
    if (!runtime) runtime = await boot.catch(() => undefined)
    await (shutdown ?? runtime?.stop())
  }
})

it('returns unavailable health when no pool can start without creating a replacement wallet', async () => {
  const opened = jest.spyOn(wallets, 'openWallet')
  const runtime = await server.bootstrap()
  try {
    await request(runtime.api).get('/live').expect(204)
    await request(runtime.api).get('/health').expect(503, { status: 'unavailable' })
    await request(runtime.api).get('/api/lanes').expect(200, { lanes: ['primary'] })
    await request(runtime.api).get('/api/beacon').expect(503, { error: 'Pool is offline' })
    await request(runtime.admin).get('/api/admin/beacon').expect(401)
    const admin = await request(runtime.admin).get('/api/admin/beacon').auth(adminUser, adminPassword).expect(503)
    expect(admin.body).toEqual({ code: 'SQLITE_CANTOPEN', error: expect.stringContaining('REQUIRE_EXISTING_WALLET=1') })
    expect(existsSync(join(directory, 'coinflip.db'))).toBe(false)
    expect(opened).not.toHaveBeenCalled()
  } finally { await runtime.stop() }
})

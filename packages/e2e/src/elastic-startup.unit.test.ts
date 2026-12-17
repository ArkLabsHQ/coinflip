import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { hashSync } from 'bcryptjs'
import request from 'supertest'
import type { Wallet } from '@arkade-os/sdk'
import type { PoolGameDescriptor } from 'arkade-coinflip'
import type { FlipReceipt } from 'arkade-coinflip/dist/beacon-vault.js'
import { createProcessShutdown } from 'arkade-coinflip-server/dist/shutdown.js'
import type { SQLExecutor } from 'arkade-coinflip-server/dist/db.js'

type ServerModule = typeof import('arkade-coinflip-server')
type StorageModule = typeof import('arkade-coinflip-server/dist/db.js')
type WalletModule = typeof import('arkade-coinflip-server/dist/wallet.js')
type Runtime = Awaited<ReturnType<ServerModule['bootstrap']>>

const originalEnv = process.env
const adminUser = 'operator'
const adminPassword = 'test-password'
const network = { network: 'regtest', operatorUrl: 'http://operator.invalid', esploraUrl: null }
let directory: string
let server: ServerModule
let storage: StorageModule
let wallets: WalletModule
let vault: typeof import('arkade-coinflip/dist/beacon-vault.js')
let adapter: typeof import('arkade-coinflip-server/dist/pool/adapter.js')
let sdk: typeof import('@arkade-os/sdk')

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'arcade-startup-'))
  process.env = { ...originalEnv, DATA_DIR: directory, REQUIRE_EXISTING_WALLET: '1',
    ARK_SERVER_URL: network.operatorUrl, ARK_SERVER_PUBLIC_URL: network.operatorUrl, ESPLORA_PUBLIC_URL: '', ESPLORA_URL: '',
    ADMIN_HOST: '0.0.0.0', ADMIN_BASIC_AUTH_B64: Buffer.from(adminUser + ':' + hashSync(adminPassword, 4)).toString('base64') }
  delete process.env.BEACON_EXECUTOR_URL
  delete process.env.BEACON_EXECUTOR_ADMIN_URL
  delete process.env.CLIENT_DIR
  jest.isolateModules(() => {
    server = require('arkade-coinflip-server') as ServerModule
    storage = require('arkade-coinflip-server/dist/db.js') as StorageModule
    wallets = require('arkade-coinflip-server/dist/wallet.js') as WalletModule
    vault = require('arkade-coinflip/dist/beacon-vault.js')
    adapter = require('arkade-coinflip-server/dist/pool/adapter.js')
    sdk = require('@arkade-os/sdk')
  })
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(console, 'log').mockImplementation(() => {})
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
const vaultTerms = {
  depositFeeBps: 50, withdrawalFeeBps: 75, games: 2, admissionProof: 1, atomicLiquidity: 1,
  directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1, drand: 'evmnet',
} as const
const gameControl = 'ab'.repeat(32) + '0200'
const fundedVault: PoolGameDescriptor = {
  version: 1, name: 'Elastic', ...network, controlAssetId: 'ab'.repeat(32) + '0000',
  shareAssetId: 'ab'.repeat(32) + '0100', operatorPubkey: '33'.repeat(32), operatorPayoutPkScript: '5120' + '44'.repeat(32),
  bootstrapTxid: '55'.repeat(32), operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000, checkpointPsbts: ['', ''],
  beacon: vaultTerms,
}

function deferred() {
  let resolve!: () => void
  const pending = new Promise<void>(done => { resolve = done })
  return { pending, resolve }
}

async function seedElastic(descriptor = fundedVault) {
  process.env.REQUIRE_EXISTING_WALLET = '0'
  storage.claimElasticProvision()
  const bank = storage.openElasticDb(true)
  try {
    await bank.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['key', 'elastic'])
    const repository = new server.SQLitePoolRepository(bank.executor)
    await repository.beginBootstrap({ name: descriptor.name, initialNavSats: '100000', beacon: descriptor.beacon })
    await repository.finishBootstrap(descriptor)
  } finally { bank.close() }
  process.env.REQUIRE_EXISTING_WALLET = '1'
  const { wallet, dispose } = fakeWallet()
  const open = jest.spyOn(wallets, 'openWallet').mockResolvedValue(wallet)
  jest.spyOn(server.PoolService.prototype, 'maintain').mockResolvedValue()
  jest.spyOn(sdk.arkade.Arkade, 'connect').mockResolvedValue({} as Awaited<ReturnType<typeof sdk.arkade.Arkade.connect>>)
  const makePoolAdapter = adapter.makePoolAdapter
  jest.spyOn(adapter, 'makePoolAdapter').mockImplementation(wallet => ({
    ...makePoolAdapter(wallet),
    read: async () => undefined,
  }))
  const step = jest.spyOn(vault, 'executeBeaconStep').mockResolvedValue({ action: 'waiting' })
  return { wallet, dispose, step, open }
}

async function firstGame(run: (db: SQLExecutor) => Promise<void>) {
  const game = storage.openGameJournals(0)
  try { await run(game.executor) } finally { game.close() }
}

it.each(['unsupported-proof', 'settled'] as const)('saves a late %s after shutdown starts and restores it from SQLite', async outcome => {
  const { dispose, step } = await seedElastic()
  const entered = deferred()
  const reply = deferred()
  let observedAt = 0
  step.mockImplementation(async (_client, descriptor, options) => {
    if (descriptor.controlAssetId !== gameControl) return { action: 'waiting' }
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
    expect(dispose).not.toHaveBeenCalled()
    reply.resolve()
    await shutdown
    expect(completed).toBe(2)
    expect(dispose).toHaveBeenCalledTimes(1)
  } finally {
    reply.resolve()
    await (shutdown ?? runtime.stop())
  }
  const restarted = await server.bootstrap()
  try {
    expect((await readWhenReady(restarted.api, '/api/beacon')).status).toBe(200)
    const after = await request(restarted.api).get('/api/lanes?proofHistory=true').expect(200)
    expect(after.headers['x-coinflip-instance']).toBeDefined()
    expect(after.headers['x-coinflip-instance']).not.toBe(firstInstance)
    if (outcome === 'settled') {
      await request(restarted.api).get('/api/beacon/receipts/' + settledReceipt.orderTxid)
        .expect(200).expect(({ body }) => expect(body).toMatchObject({
          status: 'settled', receipt: settledReceipt, receiptVault: { controlAssetId: gameControl },
        }))
    } else {
      const { txid, round } = fundedHead
      await request(restarted.api).get('/api/beacon').expect(200).expect(({ body }) =>
        expect(body.games[0]).toMatchObject({ admissionPause: 'unsupported-proof', rejectedBatch: { txid, round } }))
      await request(restarted.api).get('/api/lanes?proofHistory=true').expect(200).expect(({ body }) => {
        expect(body.proofHistory).toMatchObject({ complete: true, rejectedBatches: 1 })
        expect(body.proofHistory.lastRejectedAtMs).toBeGreaterThanOrEqual(observedAt)
      })
      const evmnetHistory = await request(restarted.api).get('/api/lanes?proofHistory=true&drand=evmnet').expect(200)
      expect(evmnetHistory.body.proofHistory).toMatchObject({ complete: true, rejectedBatches: 1, drand: 'evmnet' })
      expect(evmnetHistory.body.proofHistory.lastRejectedAtMs).toBeGreaterThanOrEqual(observedAt)
      await firstGame(async db => {
        const attempts = await new server.SQLiteBeaconReceipts(db).settlementAttempts(fundedHead)
        expect(attempts).toMatchObject({ ...fundedHead, count: 1, outcome })
        expect(attempts!.firstAt).toBeGreaterThanOrEqual(Math.floor(observedAt / 1000))
      })
    }
  } finally { await restarted.stop() }
}, 10_000)

it('provisions the MutinyNet wallet only from the admin console and reopens its four journals', async () => {
  jest.replaceProperty(wallets, 'operatorUrl', 'https://mutinynet.arkade.sh')
  process.env.REQUIRE_EXISTING_WALLET = '0'
  const connect = jest.spyOn(wallets, 'openWallet').mockImplementation(async db => {
    await db.run('INSERT OR IGNORE INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', ['key', 'elastic'])
    return fakeWallet().wallet
  })
  const path = '/api/admin/provision'
  const runtime = await server.bootstrap()
  try {
    await request(runtime.api).get('/api/beacon').expect(503)
    await request(runtime.api).get('/api/lanes').expect(200, { lanes: [] })
    await request(runtime.admin).get('/api/lanes').auth(adminUser, adminPassword).expect(200, { lanes: [] })
    await request(runtime.admin).get('/api/admin/beacon').auth(adminUser, adminPassword)
      .expect(200, { status: 'unprovisioned', canCreate: true })
    expect(connect).not.toHaveBeenCalled()
    const body = { confirm: 'elastic' }
    await request(runtime.admin).post(path).send(body).expect(401)
    await request(runtime.admin).post(path).auth(adminUser, adminPassword).send({}).expect(409)
    expect(storage.canProvisionElastic()).toBe(true)
    await request(runtime.admin).post(path).auth(adminUser, adminPassword).send(body).expect(201, { provisioned: true })
    await request(runtime.api).get('/api/lanes').expect(200, { lanes: ['elastic'] })
    await request(runtime.api).post(path).send(body).expect(404)
    await request(runtime.admin).post(path).auth(adminUser, adminPassword).send(body).expect(409)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(storage.canProvisionElastic()).toBe(false)
    expect(existsSync(join(directory, 'lanes', 'elastic-provisioned'))).toBe(true)
    for (let index = 0; index < 4; index++) expect(existsSync(join(directory, 'lanes', 'lane-elastic', 'game-' + index + '.db'))).toBe(true)
    const repo = new server.SQLitePoolRepository(connect.mock.calls[0][0])
    await repo.saveScalePolicy([false, true, true, true])
    await expect(repo.saveScalePolicy([true])).rejects.toThrow('Invalid vault targets')
  } finally { await runtime.stop() }
  const restarted = await server.bootstrap()
  try {
    expect((await readWhenReady(restarted.api, '/api/network')).status).toBe(200)
    expect(connect).toHaveBeenCalledTimes(2)
    await request(restarted.api).get('/api/lanes').expect(200, { lanes: ['elastic'] })
    await request(restarted.api).get('/api/beacon').expect(200)
    const db = storage.openElasticDb()
    try {
      const repo = new server.SQLitePoolRepository(db.executor)
      expect(await repo.readScalePolicy()).toEqual([false, true, true, true])
      await repo.saveScalePolicy(undefined)
      expect(await repo.readScalePolicy()).toBeUndefined()
    } finally { db.close() }
  } finally { await restarted.stop() }
})

it('auto-provisions regtest and preserves its new key if stopped before the first wallet connects', async () => {
  process.env.REQUIRE_EXISTING_WALLET = '0'
  const create = jest.spyOn(sdk.Wallet, 'create').mockResolvedValue(fakeWallet().wallet)
  const runtime = await server.bootstrap()
  await runtime.stop()
  expect(create).not.toHaveBeenCalled()
  process.env.REQUIRE_EXISTING_WALLET = '1'
  const reopened = storage.openElasticDb()
  try {
    expect(await reopened.executor.get('SELECT count(*) AS wallets FROM house_wallet')).toEqual({ wallets: 1 })
  } finally { reopened.close() }
})

it.each(['opening', 'disposal'])('bounds process exit during a stalled wallet %s without early store closure', async phase => {
  const { wallet, dispose, open } = await seedElastic()
  const entered = deferred(), release = deferred()
  open.mockImplementation(async () => {
    entered.resolve()
    if (phase === 'opening') await release.pending
    return wallet
  })
  if (phase === 'disposal') dispose.mockImplementation(() => release.pending)
  const restore = jest.spyOn(server.PoolService.prototype, 'restoreStartupHolds')
  const runtime = await server.bootstrap()
  const exit = jest.fn()
  const stop = jest.fn(() => runtime.stop())
  const shutdown = createProcessShutdown(stop, exit)
  try {
    await entered.pending
    if (phase === 'disposal') expect((await readWhenReady(runtime.api, '/api/network')).status).toBe(200)
    jest.useFakeTimers()
    const first = shutdown()
    await shutdown()
    await jest.advanceTimersByTimeAsync(7999)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(exit).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(exit).toHaveBeenCalledWith(1)
    await first
    expect(await open.mock.calls[0][0].get('SELECT public_key_hex FROM house_wallet')).toEqual({ public_key_hex: 'elastic' })
    release.resolve()
    await runtime.stop()
    expect(restore).toHaveBeenCalledTimes(phase === 'opening' ? 0 : 5)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(1)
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
  const { wallet, dispose } = await seedElastic()
  const entered = deferred(), release = deferred()
  const settle = jest.fn(async () => { entered.resolve(); await release.pending; return '23'.repeat(32) })
  Object.assign(wallet, { getBalance: async () => ({ boarding: { confirmed: 500 } }), settle })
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
    expect(dispose).not.toHaveBeenCalled()
    await request(runtime.api).get('/health').expect(503)
    await request(runtime.admin).post('/api/wallet/settle').auth(adminUser, adminPassword).send({}).expect(503)
    expect(settle).toHaveBeenCalledTimes(1)
    release.resolve()
    await shutdown
    expect(dispose).toHaveBeenCalledTimes(1)
  } finally {
    release.resolve()
    if (listener.listening) listener.close()
    await (shutdown ?? runtime.stop())
  }
}, 10_000)

it('bounds shutdown of all five keepers when one game never settles', async () => {
  const { dispose, step } = await seedElastic()
  const entered = deferred()
  step.mockImplementation(async (_client, descriptor) => {
    if (descriptor.controlAssetId !== gameControl) return { action: 'waiting' }
    entered.resolve()
    return new Promise<never>(() => {})
  })
  const runtime = await server.bootstrap()
  try {
    expect((await readWhenReady(runtime.api, '/api/beacon')).status).toBe(200)
    jest.useFakeTimers()
    runtime.start()
    await entered.pending
    let completed = 0
    const shutdown = Promise.all([runtime.stop().then(() => completed++), runtime.stop().then(() => completed++)])
    await jest.advanceTimersByTimeAsync(4999)
    expect(dispose).not.toHaveBeenCalled()
    expect(completed).toBe(0)
    await jest.advanceTimersByTimeAsync(1)
    await shutdown
    expect(completed).toBe(2)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(step.mock.calls.filter(([, descriptor]) => descriptor.controlAssetId === gameControl)).toHaveLength(1)
  } finally {
    jest.useRealTimers()
    await runtime.stop()
  }
}, 10_000)

it('restores rejected bank proof history before wallet connection and keeps the cutoff after settlement', async () => {
  const { open } = await seedElastic()
  const bank = storage.openElasticDb()
  const { controlAssetId } = fundedVault
  const { txid, round } = fundedHead
  try {
    await new server.SQLiteBeaconReceipts(bank.executor).setAdmissionHeld(controlAssetId, true, { txid, round })
  } finally { bank.close() }
  const first = deferred()
  open.mockImplementationOnce(async () => { first.resolve(); throw new Error('Operator offline') })
  const runtime = await server.bootstrap()
  let cutoff: number
  try {
    await first.pending
    await request(runtime.api).get('/api/beacon').expect(503)
    const { body } = await request(runtime.api).get('/api/lanes?proofHistory=true').expect(200)
    expect(body.proofHistory).toMatchObject({ complete: false, rejectedBatches: 1 })
    cutoff = body.proofHistory.lastRejectedAtMs
    expect(cutoff).toBeGreaterThan(0)
  } finally { await runtime.stop() }
  const saved = storage.openElasticDb()
  try { await new server.SQLiteBeaconReceipts(saved.executor).setAdmissionHeld(controlAssetId, false) }
  finally { saved.close() }
  const restarted = await server.bootstrap()
  try {
    expect((await readWhenReady(restarted.api, '/api/beacon')).status).toBe(200)
    const { body } = await request(restarted.api).get('/api/lanes?proofHistory=true').expect(200)
    expect(body.proofHistory).toEqual({ complete: true, rejectedBatches: 0, lastRejectedAtMs: cutoff })
  } finally { await restarted.stop() }
})

it.each([false, true])('restores the latest admission rejection cutoff from a game hold (saved=%s)', async saved => {
  await seedElastic()
  const rejectedAt = Date.now() - 15_000
  await firstGame(async db => {
    await db.run('INSERT INTO beacon_admission_holds(control_asset,rejected_at_ms) VALUES(?,?)', [gameControl, rejectedAt])
    if (saved) await new server.SQLiteBeaconReceipts(db).recordRejection(rejectedAt - 1000)
  })
  const runtime = await server.bootstrap()
  try {
    const table = await readWhenReady(runtime.api, '/api/beacon')
    expect(table.body.games[0]).toMatchObject({ admissionRejectedAt: rejectedAt })
    expect(table.body.games[1].admissionRejectedAt).toBeUndefined()
    const { body } = await request(runtime.api).get('/api/lanes?proofHistory=true').expect(200)
    expect(body.proofHistory).toMatchObject({ complete: true, rejectedBatches: 0, lastRejectedAtMs: rejectedAt })
  } finally { await runtime.stop() }
})

it.each([
  ['transaction ID', ['bad-transaction', 34757129, null], false, 'bad-transaction'],
  ['round', ['23'.repeat(32), 0, null], false, undefined],
  ['admission timestamp', [null, null, 'bad-admission-cutoff'], false, 'bad-admission-cutoff'],
  ['history timestamp', [null, null, 1000], true, 'bad-shared-cutoff'],
] as const)('keeps funding fenced on invalid game %s without propagating a hold to other vaults', async (_field, fields, badHistory, secret) => {
  await seedElastic()
  await firstGame(async db => {
    await db.run('INSERT INTO beacon_admission_holds(control_asset,rejected_txid,rejected_round,rejected_at_ms) VALUES(?,?,?,?)', [gameControl, ...fields])
    await db.run('INSERT INTO beacon_last_rejection(slot,at_ms) VALUES(1,?)', [badHistory ? secret : 1000])
  })
  const runtime = await server.bootstrap()
  try {
    const table = await readWhenReady(runtime.api, '/api/beacon')
    expect(table.status).toBe(200)
    expect(table.body.games).toHaveLength(4)
    expect(table.body.games[0].admissionPause).toBeDefined()
    expect(table.body.games[0].rejectedBatch).toBeUndefined()
    expect(table.body.games[1].admissionPause).toBeUndefined()
    expect(table.body.admissionPause).toBeUndefined()
    const history = await request(runtime.api).get('/api/lanes?proofHistory=true').expect(200)
    expect(history.body.proofHistory.complete).toBe(false)
    if (secret) expect(table.text + history.text).not.toContain(secret)
  } finally { await runtime.stop() }
})

it('keeps vault recovery online when a saved operator check cannot be restored', async () => {
  await seedElastic()
  const main = storage.openElasticDb()
  try {
    await main.executor.run("INSERT INTO beacon_operator_check VALUES(1, 'incomplete', 'check', '{}')")
  } finally { main.close() }
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {})
  const runtime = await server.bootstrap()
  try {
    expect((await readWhenReady(runtime.api, '/api/beacon')).status).toBe(200)
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Cannot restore beacon check'))
    await request(runtime.admin).get('/api/admin/quicknet?drand=evmnet').expect(401)
    await request(runtime.admin).post('/api/admin/quicknet?drand=evmnet').send({}).expect(401)
    await request(runtime.admin).get('/api/admin/quicknet?drand=evmnet').auth(adminUser, adminPassword).expect(503)
    await request(runtime.api).post('/api/admin/quicknet?drand=evmnet').send({}).expect(404)
  } finally { await runtime.stop() }
})

it('retries a transient proof history read while Elastic continues to serve requests', async () => {
  await seedElastic()
  const cutoff = Date.now() - 10_000
  const bank = storage.openElasticDb()
  try { await new server.SQLiteBeaconReceipts(bank.executor).recordRejection(cutoff) }
  finally { bank.close() }
  jest.spyOn(server.SQLiteBeaconReceipts.prototype, 'lastRejection').mockRejectedValueOnce(new Error('Transient read failure'))
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'performance'] })
  const runtime = await server.bootstrap()
  try {
    await jest.advanceTimersByTimeAsync(0)
    await request(runtime.api).get('/api/network').expect(200, network)
    const history = () => request(runtime.api).get('/api/lanes?proofHistory=true').expect(200)
    expect((await history()).body.proofHistory.complete).toBe(false)
    await jest.advanceTimersByTimeAsync(5000)
    expect((await history()).body.proofHistory).toEqual({ complete: true, rejectedBatches: 0, lastRejectedAtMs: cutoff })
  } finally {
    await runtime.stop()
    jest.useRealTimers()
  }
})

it('serves Elastic at the root and ignores other wallet directories, including their receipts', async () => {
  const { open } = await seedElastic()
  const sentinel = 'not an Elastic journal'
  const files = ['direct', 'paired'].map(id => {
    const folder = join(directory, 'lanes', 'lane-' + id)
    mkdirSync(folder)
    return join(folder, 'coinflip.db')
  })
  files.push(join(directory, 'coinflip.db'))
  for (const file of files) writeFileSync(file, sentinel)
  process.env.CLIENT_DIR = join(directory, 'client')
  mkdirSync(process.env.CLIENT_DIR)
  writeFileSync(join(process.env.CLIENT_DIR, 'index.html'), 'client')
  const runtime = await server.bootstrap()
  try {
    expect(await readWhenReady(runtime.api, '/api/network')).toMatchObject({ status: 200, body: network })
    await request(runtime.api).get('/health').expect(200, { status: 'ok' })
    await request(runtime.api).get('/api/lanes').expect(200, { lanes: ['elastic'] })
    await request(runtime.api).get('/api/lanes?proofHistory=true&drand=unknown').expect(400)
    await request(runtime.api).get('/api/admin/beacon').expect(404)
    await request(runtime.admin).get('/api/admin/beacon').expect(401)
    await request(runtime.admin).get('/api/admin/beacon').auth(adminUser, adminPassword).expect(200)
    const setup = '/api/admin/beacon/bootstrap'
    for (const beacon of [{ ...vaultTerms, elasticDirect: undefined }, { ...vaultTerms, drand: 'quicknet' }]) {
      await request(runtime.admin).post(setup).auth(adminUser, adminPassword).send({ beacon }).expect(409)
    }
    await request(runtime.api).post('/api/beacon/direct').send({ controlAssetId: fundedVault.controlAssetId })
      .expect(409, { status: 'not-submitted' })
    await request(runtime.admin).get('/').expect(401)
    await request(runtime.admin).get('/').auth(adminUser, adminPassword).expect(200, /Create Elastic wallet/)
    await request(runtime.admin).get('/lanes/elastic/').auth(adminUser, adminPassword).expect(302).expect('Location', '/')
    for (const path of ['/', '/pool', '/how-it-works']) {
      const url = path + '?wager=abc%2F123&view=receipt'
      await request(runtime.api).get('/lanes/elastic' + url).expect(302).expect('Location', url)
      await request(runtime.api).get(url).expect(200, 'client')
    }
    for (const id of ['direct', 'paired', 'other']) {
      for (const path of ['/', '/pool', '/api/beacon', '/api/beacon/receipts/' + settledReceipt.orderTxid]) {
        await request(runtime.api).get('/lanes/' + id + path).expect(404)
      }
      await request(runtime.admin).get('/lanes/' + id + '/').auth(adminUser, adminPassword).expect(404)
    }
    await request(runtime.api).get('/lanes/elastic/api/beacon').expect(404)
    await request(runtime.admin).get('/lanes/elastic/api/admin/beacon').auth(adminUser, adminPassword).expect(404)
    expect(open).toHaveBeenCalledTimes(1)
    expect(await open.mock.calls[0][0].get('SELECT public_key_hex FROM house_wallet')).toEqual({ public_key_hex: 'elastic' })
    for (const file of files) expect(readFileSync(file, 'utf8')).toBe(sentinel)
  } finally { await runtime.stop() }
})

it.each([false, true])('keeps every game offline during wallet startup and handles late completion (stopping=%s)', async stopping => {
  const { open, wallet, dispose } = await seedElastic()
  await firstGame(db => new server.SQLiteBeaconReceipts(db).save([settledReceipt]))
  const release = deferred(), entered = deferred()
  open.mockImplementation(async () => { entered.resolve(); await release.pending; return wallet })
  const start = jest.spyOn(server.BeaconService.prototype, 'start')
  const boot = server.bootstrap()
  const deadline = new AbortController()
  let runtime: Runtime | undefined
  let shutdown: Promise<void> | undefined
  try {
    runtime = await Promise.race([
      boot,
      delay(2000, undefined, { signal: deadline.signal }).then(() => { throw new Error('Wallet blocked application startup') }),
    ])
    await entered.pending
    runtime.start()
    runtime.start()
    await request(runtime.api).get('/live').expect(204)
    await request(runtime.api).get('/health').expect(503)
    await request(runtime.api).get('/api/lanes').expect(200, { lanes: ['elastic'] })
    for (const path of ['/api/beacon', '/api/beacon/activity', '/api/beacon/receipts/' + settledReceipt.orderTxid]) {
      await request(runtime.api).get(path).expect('Cache-Control', 'no-store').expect(503, { error: 'Pool is offline' })
    }
    expect(start).not.toHaveBeenCalled()
    if (stopping) {
      shutdown = runtime.stop()
      release.resolve()
      await shutdown
      expect(start).not.toHaveBeenCalled()
      expect(dispose).toHaveBeenCalledTimes(1)
    } else {
      release.resolve()
      expect((await readWhenReady(runtime.api, '/api/beacon')).status).toBe(200)
      expect(start).toHaveBeenCalledTimes(5)
      await request(runtime.api).get('/api/beacon/receipts/' + settledReceipt.orderTxid).expect(200)
        .expect(({ body }) => expect(body).toMatchObject({ status: 'settled', receiptVault: { controlAssetId: gameControl } }))
    }
  } finally {
    deadline.abort()
    release.resolve()
    if (!runtime) runtime = await boot.catch(() => undefined)
    await (shutdown ?? runtime?.stop())
  }
}, 10_000)

it.each([undefined, 1] as const)('archives a closed founder pool once and preserves its journal for partialFill=%s', async partialFill => {
  const descriptor = { ...fundedVault, beacon: { ...vaultTerms, partialFill } }
  await seedElastic(descriptor)
  const bank = storage.openElasticDb()
  const id = fundedVault.controlAssetId
  const txid = '11'.repeat(32)
  try {
    const repo = new server.SQLitePoolRepository(bank.executor)
    await bank.executor.run("UPDATE arcade_bootstrap SET journal_json='{}' WHERE id=1")
    await repo.saveScalePolicy([false, false, false, false])
    expect(await repo.archiveRetired(id, txid)).toBe(false)
    await bank.executor.run("INSERT INTO beacon_redemptions VALUES(?,'{}')", [id])
    await repo.saveScalePolicy([false, false, true, false])
    expect(await repo.archiveRetired(id, txid)).toBe(false)
    await repo.saveScalePolicy([false, false, false, false])
    expect(await repo.archiveRetired(gameControl, txid)).toBe(false)
    await bank.executor.run("UPDATE arcade_bootstrap SET descriptor_json=json_set(descriptor_json,'$.beacon.partialFill',2)")
    expect(await repo.archiveRetired(id, txid)).toBe(false)
    await bank.executor.run("UPDATE arcade_bootstrap SET descriptor_json=?", [JSON.stringify(descriptor)])
    expect(await repo.archiveRetired(id, txid)).toBe(true)
    expect(await repo.bootstrap()).toBeUndefined()
    expect(await repo.beginBootstrap({ name: 'Next' })).toBe(true)
    expect(await repo.archiveRetired(id, txid)).toBe(false)
  } finally { bank.close() }
  const restart = storage.openElasticDb()
  try {
    expect(await restart.executor.get('SELECT public_key_hex FROM house_wallet')).toEqual({ public_key_hex: 'elastic' })
    expect(await restart.executor.get('SELECT * FROM arcade_retired_pools')).toMatchObject({
      control_asset: id, retirement_txid: txid, descriptor_json: JSON.stringify(descriptor), journal_json: '{}',
    })
    expect((await new server.SQLitePoolRepository(restart.executor).bootstrap())?.status).toBe('creating')
  } finally { restart.close() }
})

it('refuses to open a different vault descriptor in the Elastic wallet', async () => {
  const { open } = await seedElastic()
  const bank = storage.openElasticDb()
  try {
    const descriptor = { ...fundedVault, beacon: { ...vaultTerms, elasticDirect: undefined } }
    await bank.executor.run('UPDATE arcade_bootstrap SET descriptor_json=? WHERE id=1', [JSON.stringify(descriptor)])
  } finally { bank.close() }
  const runtime = await server.bootstrap()
  try {
    await request(runtime.api).get('/health').expect(503)
    await request(runtime.api).get('/api/beacon').expect(503)
    expect(open).not.toHaveBeenCalled()
  } finally { await runtime.stop() }
})

it('does not replace a missing game journal even when creation is enabled', async () => {
  const { open } = await seedElastic()
  const file = join(directory, 'lanes', 'lane-elastic', 'game-2.db')
  unlinkSync(file)
  process.env.REQUIRE_EXISTING_WALLET = '0'
  const runtime = await server.bootstrap()
  try {
    await request(runtime.api).get('/health').expect(503)
    await request(runtime.admin).post('/api/admin/provision').auth(adminUser, adminPassword).send({ confirm: 'elastic' }).expect(409)
    await request(runtime.admin).get('/api/admin/beacon').auth(adminUser, adminPassword).expect(503)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'SQLITE_CANTOPEN', error: expect.stringContaining('game-2.db') }))
    expect(existsSync(file)).toBe(false)
    expect(open).not.toHaveBeenCalled()
  } finally { await runtime.stop() }
})

it('retries a transient wallet connection failure with the same bank and game journals', async () => {
  const { open, dispose } = await seedElastic()
  await firstGame(db => new server.SQLiteBeaconReceipts(db).save([settledReceipt]))
  open.mockRejectedValueOnce(new Error('Operator temporarily offline'))
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'performance'] })
  const runtime = await server.bootstrap()
  try {
    await jest.advanceTimersByTimeAsync(0)
    await request(runtime.api).get('/health').expect(503)
    await request(runtime.api).get('/api/beacon/receipts/' + settledReceipt.orderTxid).expect(503)
    expect(open).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(5000)
    expect(open).toHaveBeenCalledTimes(2)
    expect(await open.mock.calls[1][0].get('SELECT public_key_hex FROM house_wallet')).toEqual({ public_key_hex: 'elastic' })
    await request(runtime.api).get('/health').expect(200, { status: 'ok' })
    await request(runtime.api).get('/api/beacon/receipts/' + settledReceipt.orderTxid).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ status: 'settled', receipt: settledReceipt }))
  } finally {
    jest.useRealTimers()
    await runtime.stop()
  }
  expect(dispose).toHaveBeenCalledTimes(1)
})

it('reports unavailable health when the required Elastic wallet is missing', async () => {
  const opened = jest.spyOn(wallets, 'openWallet')
  const runtime = await server.bootstrap()
  try {
    await request(runtime.api).get('/live').expect(204)
    await request(runtime.api).get('/health').expect(503, { status: 'unavailable' })
    await request(runtime.api).get('/api/lanes').expect(200, { lanes: ['elastic'] })
    await request(runtime.api).get('/api/beacon').expect(503, { error: 'Pool is offline' })
    await request(runtime.admin).get('/api/admin/beacon').expect(401)
    const admin = await request(runtime.admin).get('/api/admin/beacon').auth(adminUser, adminPassword).expect(503)
    expect(admin.body).toEqual({ code: 'SQLITE_CANTOPEN', error: expect.stringContaining('REQUIRE_EXISTING_WALLET=1') })
    expect(existsSync(join(directory, 'lanes'))).toBe(false)
    expect(opened).not.toHaveBeenCalled()
  } finally { await runtime.stop() }
})

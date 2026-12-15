import Database from 'better-sqlite3'
import express from 'express'
import request from 'supertest'
import { QUICKNET, timeOfRound } from '@arkade-os/spellbook/quicknet'
import { arkade, asset, networks, SingleKey, Transaction, type SubscriptionResponse, type Wallet } from '@arkade-os/sdk'
import { base64 } from '@scure/base'
import type { PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip'
import { executeBeaconStep, recoverCheckedAdmission, recoverIndexedBeaconBatch, recoverBeaconReceipt, refundNextBeaconOrder, type FlipReceipt } from 'arkade-coinflip/dist/beacon-vault.js'
import { registerBeaconRenewals } from 'arkade-coinflip/dist/beacon-executor.js'
import { assertRecentQuicknetCheck } from 'arkade-coinflip/dist/quicknet-check.js'
import { readPoolActivity, readRetiredPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import {
  BEACON_SCHEMA, BeaconService, OperatorProofGate, POOL_SCHEMA, PoolService, SQLiteBeaconReceipts, SQLitePoolRepository,
  createBeaconAdminRoutes, createBeaconRoutes,
} from 'arkade-coinflip-server'
import { makePoolAdapter, type PoolAdapter } from 'arkade-coinflip-server/dist/pool/adapter.js'

jest.mock('arkade-coinflip/dist/quicknet-check.js', () => ({ assertRecentQuicknetCheck: jest.fn() }))
jest.mock('arkade-coinflip/dist/beacon-vault.js', () => ({
  ...jest.requireActual('arkade-coinflip/dist/beacon-vault.js'),
  executeBeaconStep: jest.fn(),
  recoverIndexedBeaconBatch: jest.fn(),
  recoverCheckedAdmission: jest.fn(),
  recoverBeaconReceipt: jest.fn(),
  refundNextBeaconOrder: jest.fn(),
}))
jest.mock('arkade-coinflip/dist/beacon-executor.js', () => ({ registerBeaconRenewals: jest.fn() }))
jest.mock('arkade-coinflip/dist/pool-activity.js', () => ({
  readPoolActivity: jest.fn(),
  readRetiredPoolActivity: jest.fn(),
}))

const setup = { name: 'Local Beacon vault', initialNavSats: '100000', beacon: { depositFeeBps: 50, withdrawalFeeBps: 75, games: 2 as const } }
const descriptor: PoolGameDescriptor = {
  version: 1, name: setup.name, network: 'regtest', operatorUrl: 'http://operator.invalid',
  controlAssetId: `${'11'.repeat(32)}:0`, shareAssetId: `${'22'.repeat(32)}:1`,
  operatorPubkey: '33'.repeat(32), operatorPayoutPkScript: `5120${'44'.repeat(32)}`, bootstrapTxid: '55'.repeat(32),
  operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000, checkpointPsbts: ['', ''], beacon: { ...setup.beacon, admissionProof: 1 as const },
}
const snapshot = {
  outpoint: { txid: '66'.repeat(32), vout: 0 }, phase: 'idle', navSats: '100000',
} as PoolGameSnapshot
const retiredReport: Awaited<ReturnType<typeof readRetiredPoolActivity>> = {
  lastIdleTxid: snapshot.outpoint.txid, burnTxid: '76'.repeat(32), sharesBurned: '100000000000',
  finalWithdrawalSats: '99510', withdrawalsSats: '99510', equitySats: '0',
  initialSupply: '100000000000', supply: '0', initialSats: '100000', depositsSats: '0', stakedSats: '500',
  paidSats: '990', feesSats: '0', gamePnlSats: '-490', lockedStakeSats: '0',
}
const receipt: FlipReceipt = {
  round: 45, slot: 0, txid: '77'.repeat(32), orderTxid: 'aa'.repeat(32),
  signature: '89'.repeat(48), randomness: 'ab'.repeat(32), stakeSats: 1000, payoutSats: 1980,
  side: 'tails', result: 'tails', code: 1, roll: 63, ticketHex: '10'.repeat(58), edgeBps: 100,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const pending = new Promise<T>(done => { resolve = done })
  return { pending, resolve }
}

describe('Beacon server lifecycle', () => {
  let db: Database.Database
  let pool: SQLitePoolRepository
  let receipts: SQLiteBeaconReceipts
  let beacon: BeaconService
  let app: ReturnType<typeof express>
  let publicApi: ReturnType<typeof express>
  let service: PoolService
  let adapter: { read: jest.Mock; bootstrap: jest.Mock }
  const maintain = jest.fn(async (_canStart?: (head: PoolGameSnapshot) => Promise<boolean>) => {})

  function serve(config?: NonNullable<ConstructorParameters<typeof BeaconService>[5]>, gate?: OperatorProofGate) {
    beacon = new BeaconService({} as Wallet, pool, adapter, receipts, maintain, config, gate)
    publicApi = express().use(createBeaconRoutes(beacon))
    app = express().use(express.json()).use(createBeaconRoutes(beacon))
      .use(createBeaconAdminRoutes(service, beacon))
  }

  beforeEach(() => {
    jest.clearAllMocks()
    maintain.mockReset().mockResolvedValue(undefined)
    db = new Database(':memory:')
    db.exec(POOL_SCHEMA)
    db.exec(BEACON_SCHEMA)
    const sql = {
      run: async (query: string, values: unknown[] = []) => { db.prepare(query).run(...values) },
      get: async <T>(query: string, values: unknown[] = []) => db.prepare(query).get(...values) as T | undefined,
      all: async <T>(query: string, values: unknown[] = []) => db.prepare(query).all(...values) as T[],
    }
    pool = new SQLitePoolRepository(sql)
    receipts = new SQLiteBeaconReceipts(sql)
    adapter = { read: jest.fn().mockResolvedValue(snapshot), bootstrap: jest.fn().mockResolvedValue({ descriptor, snapshot }) }
    jest.spyOn(arkade.Arkade, 'connect').mockResolvedValue({} as arkade.Arkade)
    service = new PoolService(pool, adapter as unknown as PoolAdapter)
    serve()
  })

  afterEach(() => {
    beacon.stop()
    jest.restoreAllMocks()
    db.close()
  })

  it.each(['descriptor', 'connection'])('keeps unchecked MutinyNet vaults in recovery with no stored refusal (%s)', async source => {
    const original = { ...descriptor, network: source === 'descriptor' ? 'mutinynet' : 'regtest', beacon: setup.beacon }
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(original)
    const wallet = { network: { name: source === 'connection' ? 'mutinynet' : 'regtest' } } as Wallet
    for (let boot = 0; boot < 2; boot++) {
      const keeper = new BeaconService(wallet, pool, adapter, receipts, maintain)
      const api = express().use(createBeaconRoutes(keeper))
      await request(api).get('/api/beacon').expect(200).expect(({ body }) => {
        expect(body).toMatchObject({ status: 'paused', admissionPause: 'recovery-only', snapshot })
        expect(body.rejectedBatch).toBeUndefined()
      })
      jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
        expect(options?.recoveryOnly).toBe(true)
        return { action: 'refunded' }
      })
      expect(await keeper.tick()).toBe(true)
      await keeper.shutdown()
    }
    expect(await receipts.admissionHeld(original.controlAssetId)).toBe(false)
    expect(await receipts.lastRejection()).toBe(0)
  })

  it('lets a state lookup recover after four seconds without accepting the old head', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const old = deferred<PoolGameSnapshot>()
    const current = { ...snapshot, outpoint: { ...snapshot.outpoint, txid: '13'.repeat(32) }, navSats: '101000' }
    adapter.read.mockReturnValueOnce(old.pending).mockResolvedValue(current)

    jest.useFakeTimers()
    try {
      const observed = jest.fn()
      const stale = expect(beacon.state().catch(error => {
        observed()
        throw error
      })).rejects.toThrow()
      await jest.advanceTimersByTimeAsync(3999)
      expect(adapter.read).toHaveBeenCalledTimes(1)
      expect(observed).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)
      await stale

      expect(await beacon.state()).toMatchObject({ status: 'ready', snapshot: current })
      old.resolve(snapshot)
      await jest.advanceTimersByTimeAsync(0)
      expect(await beacon.state()).toMatchObject({ status: 'ready', snapshot: current })
      expect(adapter.read).toHaveBeenCalledTimes(2)
    } finally { jest.useRealTimers() }
  })

  it('serves the replacement head when the control output is briefly absent from the index', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const replacement = { ...snapshot, outpoint: { ...snapshot.outpoint, txid: '13'.repeat(32) }, navSats: '101000' }
    adapter.read.mockResolvedValueOnce(undefined).mockResolvedValueOnce(replacement)

    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ status: 'ready', snapshot: replacement })
    })
    expect(adapter.read).toHaveBeenCalledTimes(2)
  })

  it('reports an unavailable vault if its control output is still absent after one retry', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    expect(await beacon.state()).toMatchObject({ status: 'ready', snapshot })
    adapter.read.mockClear().mockResolvedValue(undefined)

    expect(await beacon.state(true)).toMatchObject({ status: 'unavailable', snapshot: null })
    expect(adapter.read).toHaveBeenCalledTimes(2)
  })

  it('retries stalled history reads without allowing the old read to replace the current report', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const report = { head: snapshot.outpoint.txid, events: [], initialSupply: '100000000000', supply: '100000000000',
      initialSats: '100000', depositsSats: '0', withdrawalsSats: '0', stakedSats: '0', paidSats: '0', feesSats: '0',
      gamePnlSats: '0', lockedStakeSats: '0' }
    const old = deferred<typeof report>()
    const read = jest.mocked(readPoolActivity)
      .mockReturnValueOnce(old.pending)
      .mockResolvedValueOnce(report)

    jest.useFakeTimers()
    try {
      const timedOut = expect(beacon.activity()).rejects.toThrow()
      await jest.advanceTimersByTimeAsync(6000)
      await timedOut
      expect(read).toHaveBeenCalledTimes(1)

      expect(await beacon.activity()).toEqual(report)
      old.resolve({ ...report, gamePnlSats: '1000' })
      await jest.advanceTimersByTimeAsync(0)
      expect(await beacon.activity()).toEqual(report)
      expect(read).toHaveBeenCalledTimes(2)
    } finally { jest.useRealTimers() }
  })

  it('can reconnect the keeper, both refund queues and receipt readers after four lost handshakes', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap({ ...descriptor, beacon: { ...descriptor.beacon, atomicLiquidity: 1 } })
    const lost = deferred<arkade.Arkade>()
    const connect = jest.mocked(arkade.Arkade.connect)
    for (let i = 0; i < 4; i++) connect.mockReturnValueOnce(lost.pending)
    jest.spyOn(console, 'error').mockImplementation(() => {})
    const step = jest.mocked(executeBeaconStep).mockResolvedValue({ action: 'waiting' })
    const cleanup = jest.mocked(refundNextBeaconOrder).mockResolvedValue({ action: 'waiting' })
    jest.mocked(recoverBeaconReceipt).mockResolvedValueOnce('refunded')
    jest.useFakeTimers()
    try {
      beacon.start()
      const first = expect(beacon.receipt(receipt.orderTxid)).rejects.toThrow(/deadline/)
      await jest.advanceTimersByTimeAsync(10_000)
      await first
      expect(connect).toHaveBeenCalledTimes(4)
      expect(step).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(2500)
      expect(step).toHaveBeenCalled()
      expect(cleanup.mock.calls.map(args => args[4]).sort()).toEqual(['liquidity', 'wager'])
      await expect(beacon.receipt(receipt.orderTxid)).resolves.toEqual({ status: 'refunded' })
      expect(connect).toHaveBeenCalledTimes(8)
      lost.resolve({} as arkade.Arkade)
      await jest.advanceTimersByTimeAsync(2000)
      expect(connect).toHaveBeenCalledTimes(8)
    } finally {
      beacon.stop()
      step.mockReset()
      cleanup.mockReset()
      jest.mocked(recoverBeaconReceipt).mockReset()
      jest.useRealTimers()
    }
  })

  it.each(['pending', 'error'])('prefers a committed payout when an older lookup returns %s', async mode => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const release = deferred<void>()
    const entered = deferred<void>()
    jest.mocked(recoverBeaconReceipt).mockImplementationOnce(async () => {
      entered.resolve()
      await release.pending
      if (mode === 'error') throw new Error('index unavailable')
      return undefined
    })
    const read = beacon.receipt(receipt.orderTxid)
    await entered.pending
    await receipts.save([receipt])
    await expect(beacon.receipt(receipt.orderTxid)).resolves.toEqual({ status: 'settled', receipt })
    release.resolve()
    await expect(read).resolves.toEqual({ status: 'settled', receipt })
    expect(recoverBeaconReceipt).toHaveBeenCalledTimes(1)
  })

  it('shares each receipt lookup and retries expired reads without persisting late results', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const old = deferred<FlipReceipt>()
    const fresh = deferred<'refunded'>()
    const id = receipt.orderTxid
    const otherId = 'ab'.repeat(32)
    const recover = jest.mocked(recoverBeaconReceipt)
      .mockReturnValueOnce(old.pending)
      .mockReturnValueOnce(fresh.pending)
      .mockResolvedValueOnce(undefined)

    jest.useFakeTimers()
    try {
      const observed = jest.fn()
      const first = expect(beacon.receipt(id).catch(error => {
        observed()
        throw error
      })).rejects.toThrow()
      const peer = expect(beacon.receipt(id)).rejects.toThrow()
      await jest.advanceTimersByTimeAsync(5999)
      expect(recover).toHaveBeenCalledTimes(1)
      expect(observed).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)
      await Promise.all([first, peer])

      const retry = beacon.receipt(id)
      await jest.advanceTimersByTimeAsync(0)
      expect(await beacon.receipt(otherId)).toEqual({ status: 'pending', admission: undefined })
      old.resolve(receipt)
      await jest.advanceTimersByTimeAsync(0)
      const joined = beacon.receipt(id)
      await jest.advanceTimersByTimeAsync(0)
      expect(recover.mock.calls.map(([, , order]) => order)).toEqual([id, id, otherId])
      expect(await receipts.receipt(id)).toBeUndefined()
      fresh.resolve('refunded')
      await expect(Promise.all([retry, joined])).resolves.toEqual([{ status: 'refunded' }, { status: 'refunded' }])
    } finally { jest.useRealTimers() }
  })

  it('bounds outstanding reads to two per receipt without blocking another order', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const first = deferred<undefined>()
    const second = deferred<undefined>()
    const id = receipt.orderTxid
    const otherId = 'ab'.repeat(32)
    const recover = jest.mocked(recoverBeaconReceipt)
      .mockReturnValueOnce(first.pending)
      .mockReturnValueOnce(second.pending)
      .mockResolvedValueOnce('refunded')
      .mockResolvedValueOnce('refunded')

    jest.useFakeTimers()
    try {
      const stale = expect(beacon.receipt(id)).rejects.toThrow()
      await jest.advanceTimersByTimeAsync(6000)
      await stale
      const stalledRetry = expect(beacon.receipt(id)).rejects.toThrow()
      await jest.advanceTimersByTimeAsync(6000)
      await stalledRetry

      await expect(beacon.receipt(id)).rejects.toThrow(/busy/i)
      expect(recover).toHaveBeenCalledTimes(2)
      expect(await beacon.receipt(otherId)).toEqual({ status: 'refunded' })
      first.resolve(undefined)
      await jest.advanceTimersByTimeAsync(0)
      expect(await beacon.receipt(id)).toEqual({ status: 'refunded' })
      expect(recover.mock.calls.map(([, , order]) => order)).toEqual([id, id, otherId, id])
      second.resolve(undefined)
      await jest.advanceTimersByTimeAsync(0)
    } finally { jest.useRealTimers() }
  })

  it('shares indexed history by vault head and retries incomplete reads without leaking index errors', async () => {
    const url = '/api/beacon/activity'
    await request(app).post('/api/admin/beacon/bootstrap').send(setup).expect(200)
    const head = snapshot.outpoint.txid, next = '77'.repeat(32)
    const report = { head, events: [], initialSupply: '100000000000', supply: '100000000000', initialSats: '100000', depositsSats: '0', withdrawalsSats: '0',
      stakedSats: '0', paidSats: '0', feesSats: '0', gamePnlSats: '0', lockedStakeSats: '0' }
    const read = jest.mocked(readPoolActivity)
      .mockRejectedValueOnce(new Error('private index failure'))
      .mockResolvedValueOnce(report)
      .mockResolvedValueOnce({ ...report, head: next })
    await request(publicApi).get(url).expect(503).expect('Cache-Control', 'no-store')
      .expect({ error: 'Pool history is incomplete. Retry after the index updates.' })
    await Promise.all([1, 2].map(() => request(publicApi).get(url).expect(200).expect(report)))
    expect(read).toHaveBeenCalledTimes(2)
    adapter.read.mockResolvedValue({ ...snapshot, outpoint: { txid: next, vout: 0 } })
    await beacon.state(true)
    await request(publicApi).get(url).expect(200).expect({ ...report, head: next })
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('serves verified retirement only after the control output disappears', async () => {
    const url = '/api/beacon/retirement'
    const read = jest.mocked(readRetiredPoolActivity).mockResolvedValue(retiredReport)
    await request(publicApi).get(url).expect(404).expect('Cache-Control', 'no-store')
    await request(app).post('/api/admin/beacon/bootstrap').send(setup).expect(200)
    await request(publicApi).get(url).expect(404)
    expect(read).not.toHaveBeenCalled()

    adapter.read.mockResolvedValue(undefined)
    await beacon.state(true)
    await Promise.all([1, 2].map(() => request(publicApi).get(url).expect(200, retiredReport).expect('Cache-Control', 'no-store')))
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenLastCalledWith(expect.anything(), descriptor)
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ status: 'unavailable', snapshot: null })
    })
    adapter.read.mockResolvedValue(snapshot)
    await beacon.state(true)
    await request(publicApi).get(url).expect(404)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('throttles incomplete retirement reads and retries after the deadline', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    adapter.read.mockResolvedValue(undefined)
    const read = jest.mocked(readRetiredPoolActivity)
      .mockRejectedValueOnce(new Error('private index failure'))
      .mockResolvedValue(retiredReport)
    const url = '/api/beacon/retirement'
    await request(publicApi).get(url).expect(503, { error: 'Pool retirement has not been verified' })
      .expect('Cache-Control', 'no-store')
    await request(publicApi).get(url).expect(503, { error: 'Pool retirement has not been verified' })
    expect(read).toHaveBeenCalledTimes(1)

    const now = Date.now()
    jest.spyOn(Date, 'now').mockReturnValue(now + 31_000)
    await request(publicApi).get(url).expect(200, retiredReport)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('cannot publish or reuse an earlier retirement after a descriptor change', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    adapter.read.mockResolvedValue(undefined)
    const old = deferred<typeof retiredReport>()
    const started = deferred<void>()
    const laterReport = { ...retiredReport, burnTxid: '87'.repeat(32) }
    const read = jest.mocked(readRetiredPoolActivity).mockImplementationOnce(() => {
      started.resolve()
      return old.pending
    }).mockResolvedValue(laterReport)
    const original = expect(beacon.retirement()).rejects.toThrow()
    await started.pending

    const next = { ...descriptor, bootstrapTxid: '98'.repeat(32) }
    db.prepare('UPDATE arcade_bootstrap SET descriptor_json=? WHERE id=1').run(JSON.stringify(next))
    await beacon.state(true)
    expect(await beacon.retirement()).toEqual(laterReport)
    old.resolve(retiredReport)
    await original
    expect(await beacon.retirement()).toEqual(laterReport)
    expect(read.mock.calls.map(([, observed]) => observed)).toEqual([descriptor, next])
  })

  it('reports a late funded batch without discarding its indexed head or disabling recovery', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-12T11:25:49Z'))
    await request(app).post('/api/admin/beacon/bootstrap').send(setup).expect(200)
    const funded = { ...snapshot, phase: 'funded', batch: { round: 34757129, ticketsHex: receipt.ticketHex } }
    adapter.read.mockResolvedValue(funded)
    now.mockReturnValue(Date.parse('2026-12-12T11:25:51Z'))
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ status: 'busy', snapshot: funded })
    })
    now.mockReturnValue(Date.parse('2026-12-12T11:26:03Z'))
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ status: 'delayed', descriptor, snapshot: funded })
    })
  })

  it('rechecks the stored proof for the current funded round only in the operator console', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const round = 34752452
    const signature = '85e83d64a1bfb4f8bf12723554487d114b59d033c223224fdce3bef878e67d50938c996fd2f466cdef9a9bad34a4aa5a'
    const funded = { ...snapshot, phase: 'funded', batch: { round, ticketsHex: receipt.ticketHex } }
    adapter.read.mockResolvedValue(funded)
    const check = (status?: string) => request(app).get('/api/admin/beacon').expect(200).expect(({ body, text }) => {
      expect(body.proofRecovery).toBe(status)
      expect(text).not.toContain(signature)
    })
    await check('missing')
    jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      expect(options?.proofStore).toBe(receipts.proofStore)
      await options!.proofStore!.save({ version: 1, chainHash: QUICKNET.chainHash, round, signature })
      return { action: 'waiting' }
    })
    await beacon.tick()
    beacon.stop()
    serve()
    await check('saved')
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body, text }) => {
      expect(body).not.toHaveProperty('proofRecovery')
      expect(text).not.toContain(signature)
    })
    adapter.read.mockResolvedValue({ ...funded, batch: { ...funded.batch, round: round + 1 } })
    await check('missing')
    adapter.read.mockResolvedValue(funded)
    db.exec("UPDATE beacon_proof SET signature = 'corrupt'")
    await check('invalid')
    db.exec('DROP TABLE beacon_proof')
    await check('unavailable')
    adapter.read.mockResolvedValue(snapshot)
    await check()
  })

  it('keeps matched rejection evidence across restart and a later transport failure without changing the live issue', async () => {
    const at = Date.parse('2026-12-12T11:25:51.123Z')
    const now = jest.spyOn(Date, 'now').mockReturnValue(at)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const funded = { ...snapshot, phase: 'funded', batch: { round: 34757129, ticketsHex: receipt.ticketHex } }
    const head = { ...funded.outpoint, round: funded.batch.round }
    const trace = {
      candidateTxid: 'ab'.repeat(32), operatorEvidence: 'matched', emulationContext: 'matched',
      failedCheck: { input: 0, script: 1, position: 425, opcode: 'OP_CHECKSIGFROMSTACK' },
      attemptWindow: { startMs: at - 90, endMs: at },
      submission: { arkPsbtSha256: '12'.repeat(32), checkpointPsbtSha256: '23'.repeat(32), operatorEcho: 'identical' },
    } as const
    const history = { ...head, count: 1, firstStartMs: at - 90, payloadChanges: 0, echoDifferences: 0, latest: trace }
    adapter.read.mockResolvedValue(funded)
    jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onSettlement?.({ ...head, outcome: 'unsupported-proof', issue: 'unsupported-proof', rejectedSettlement: trace })
      throw new Error('proof rejection')
    })
    await expect(beacon.tick()).rejects.toThrow('proof rejection')
    await beacon.shutdown()
    serve()
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body.rejectionHistory).toEqual(history)
      expect(body.settlementIssue).toBe('unsupported-proof')
      expect(body).not.toHaveProperty('rejectedSettlement')
    })
    now.mockReturnValue(at + 2000)
    jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onSettlement?.({ ...head, outcome: 'submission-failed' })
      throw new Error('network')
    })
    await expect(beacon.tick()).rejects.toThrow('network')
    for (const [server, path] of [[publicApi, '/api/beacon'], [app, '/api/admin/beacon']] as const) {
      await request(server).get(path).expect(200).expect(({ body }) => {
        expect(body.rejectionHistory).toEqual(history)
        expect(body.rejectedBatch).toEqual({ txid: head.txid, round: head.round })
        expect(body).not.toHaveProperty('settlementIssue')
        expect(body).not.toHaveProperty('rejectedSettlement')
      })
    }
    for (const modified of [
      { ...funded, outpoint: { ...funded.outpoint, txid: '88'.repeat(32) } },
      { ...funded, outpoint: { ...funded.outpoint, vout: 1 } },
      { ...funded, batch: { ...funded.batch, round: head.round + 1 } },
      snapshot,
    ]) {
      adapter.read.mockResolvedValue(modified)
      const state = await beacon.state(true)
      expect(state.rejectedBatch).toEqual({ txid: head.txid, round: head.round })
      expect(state).not.toHaveProperty('rejectionHistory')
    }
    adapter.read.mockResolvedValue(funded)
    db.exec('DROP TABLE beacon_rejection_history')
    await expect(beacon.state(true)).resolves.toMatchObject({ snapshot: funded, rejectedBatch: { txid: head.txid } })
  })

  it('reports a rejected proof for the matching funded output without exposing the operator error', async () => {
    const firstAttemptAt = Date.parse('2026-12-12T11:25:51.123Z')
    const now = jest.spyOn(Date, 'now').mockReturnValue(firstAttemptAt)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const funded = { ...snapshot, phase: 'funded', batch: { round: 34757129, ticketsHex: receipt.ticketHex } }
    adapter.read.mockResolvedValue(funded)
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body.status).toBe('busy')
      expect(body).not.toHaveProperty('settlementIssueAt')
    })

    const rawPsbt = 'private settlement PSBT'
    const rejection = Object.assign(new Error('OP_CHECKSIGFROMSTACK: unsupported pubkey scheme at private operator'), {
      metadata: { tx: rawPsbt },
    })
    const rejectedSettlement = { candidateTxid: 'ab'.repeat(32), operatorEvidence: 'matched' } as const
    const rejected: typeof executeBeaconStep = async (_client, _descriptor, options) => {
      options?.onSettlement?.({
        ...funded.outpoint, round: funded.batch.round, outcome: 'unsupported-proof',
        issue: 'unsupported-proof', rejectedSettlement,
      })
      throw rejection
    }
    jest.mocked(executeBeaconStep).mockImplementationOnce(rejected)
    await expect(beacon.tick()).rejects.toBe(rejection)
    for (const [server, path] of [[publicApi, '/api/beacon'], [app, '/api/admin/beacon']] as const) {
      await request(server).get(path).expect(200).expect(({ body, text }) => {
        expect(body).toMatchObject({
          status: 'delayed', snapshot: funded, settlementIssue: 'unsupported-proof',
          settlementIssueAt: Math.floor(firstAttemptAt / 1000),
        })
        if (server === publicApi) {
          expect(body).not.toHaveProperty('settlementAttempts')
          expect(body.rejectedSettlement).toEqual(rejectedSettlement)
        }
        else expect(body.settlementAttempts).toEqual({
          ...funded.outpoint, round: funded.batch.round, outcome: 'unsupported-proof', count: 1,
          firstAt: Math.floor(firstAttemptAt / 1000), lastAt: Math.floor(firstAttemptAt / 1000),
        })
        expect(text).not.toContain(rejection.message)
        expect(text).not.toContain(rawPsbt)
      })
    }

    const nextAttemptAt = firstAttemptAt + 1234
    now.mockReturnValue(nextAttemptAt)
    jest.mocked(executeBeaconStep).mockImplementationOnce(rejected)
    await expect(beacon.tick()).rejects.toBe(rejection)
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({
        settlementIssue: 'unsupported-proof', settlementIssueAt: Math.floor(nextAttemptAt / 1000),
        rejectedSettlement,
      })
    })

    adapter.read.mockResolvedValue({ ...funded, outpoint: { ...funded.outpoint, txid: '77'.repeat(32) } })
    now.mockReturnValue(Date.now() + 301)
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body).not.toHaveProperty('rejectedSettlement')
    })
    adapter.read.mockResolvedValue(funded)

    beacon.stop()
    serve()
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ status: 'delayed', settlementIssue: 'unsupported-proof', settlementIssueAt: Math.floor(nextAttemptAt / 1000) })
      expect(body).not.toHaveProperty('settlementAttempts')
      expect(body).not.toHaveProperty('rejectedSettlement')
    })
    await request(app).get('/api/admin/beacon').expect(200).expect(({ body }) => {
      expect(body.settlementAttempts).toMatchObject({ count: 2, firstAt: Math.floor(firstAttemptAt / 1000), lastAt: Math.floor(nextAttemptAt / 1000) })
    })
    for (const [current, status] of [
      [{ ...funded, outpoint: { ...funded.outpoint, vout: 1 } }, 'busy'],
      [{ ...funded, outpoint: { ...funded.outpoint, txid: '77'.repeat(32) } }, 'busy'],
      [{ ...funded, batch: { ...funded.batch, round: funded.batch.round + 1 } }, 'busy'],
      [snapshot, 'paused'],
    ] as const) {
      adapter.read.mockResolvedValue(current)
      now.mockReturnValue(Date.now() + 301)
      await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
        expect(body.status).toBe(status)
        expect(body).not.toHaveProperty('settlementIssue')
        expect(body).not.toHaveProperty('settlementIssueAt')
        expect(body).not.toHaveProperty('rejectedSettlement')
      })
      await request(app).get('/api/admin/beacon').expect(200).expect(({ body }) => {
        expect(body).not.toHaveProperty('settlementAttempts')
      })
    }

    adapter.read.mockResolvedValue(funded)
    now.mockReturnValue(Date.now() + 301)
    jest.mocked(executeBeaconStep).mockImplementationOnce(rejected)
    await expect(beacon.tick()).rejects.toBe(rejection)
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body.rejectedSettlement).toEqual(rejectedSettlement)
    })
    const unclassified = new Error('Temporary private operator error')
    jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onSettlement?.({ ...funded.outpoint, round: funded.batch.round, outcome: 'submission-failed' })
      throw unclassified
    })
    await expect(beacon.tick()).rejects.toBe(unclassified)
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body.status).toBe('busy')
      expect(body).not.toHaveProperty('settlementIssue')
      expect(body).not.toHaveProperty('settlementIssueAt')
      expect(body).not.toHaveProperty('rejectedSettlement')
    })
    await request(app).get('/api/admin/beacon').expect(200).expect(({ body, text }) => {
      expect(body.settlementAttempts).toMatchObject({ count: 4, outcome: 'submission-failed' })
      expect(text).not.toContain(unclassified.message)
    })
  })

  it('keeps an admission hold through restart and accepted submission until the indexed draw settles', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(50_000)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const observe = (proof: 'accepted' | 'rejected') => jest.mocked(executeBeaconStep)
      .mockImplementationOnce(async (_client, _descriptor, options) => {
        expect(options?.recoveryOnly).toBe(false)
        options?.onAdmissionProof?.(proof)
        return { action: proof === 'accepted' ? 'admitted' : 'refunded' }
      })
    expect((await beacon.state()).status).toBe('ready')
    observe('rejected')
    await beacon.tick()
    const paused = { status: 'paused', admissionPause: 'unsupported-proof', snapshot: { phase: 'idle' } }
    expect(await beacon.state()).toMatchObject(paused)
    expect(await receipts.admissionHeld(descriptor.controlAssetId)).toBe(true)
    expect(await receipts.admissionHeld(descriptor.shareAssetId)).toBe(false)
    clock.mockReturnValue(60_000)
    beacon.stop()
    serve()
    adapter.read.mockResolvedValue({ ...snapshot, outpoint: { txid: '22'.repeat(32), vout: 0 } })
    for (const [server, path] of [[publicApi, '/api/beacon'], [app, '/api/admin/beacon']] as const) {
      await request(server).get(path).expect(200).expect(({ body }) => {
        expect(body).toMatchObject({ ...paused, admissionRejectedAt: 50_000 })
        expect(body).not.toHaveProperty('settlementIssue')
      })
    }
    jest.mocked(executeBeaconStep).mockRejectedValueOnce(new Error('temporary timeout'))
    await expect(beacon.tick()).rejects.toThrow('temporary timeout')
    expect(await beacon.state()).toMatchObject(paused)
    observe('accepted')
    await beacon.tick()
    expect(await receipts.admissionHeld(descriptor.controlAssetId)).toBe(true)
    const recover = jest.mocked(recoverCheckedAdmission).mockResolvedValueOnce([receipt])
    jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onIdle?.(snapshot)
      return { action: 'waiting' }
    })
    await beacon.tick()
    expect(recover).toHaveBeenLastCalledWith(expect.anything(), descriptor, snapshot, 50_000)
    expect(await receipts.receipt(receipt.orderTxid)).toEqual(receipt)
    expect(await receipts.admissionHeld(descriptor.controlAssetId)).toBe(false)
    expect(await beacon.state()).not.toHaveProperty('admissionPause', expect.anything())
  })

  it('replays another keeper’s completed batch after restart and retries failed receipt persistence', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(100_000)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const id = descriptor.controlAssetId
    const step = jest.mocked(executeBeaconStep)
    step.mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onAdmissionProof?.('rejected')
      return { action: 'waiting' }
    })
    await beacon.tick()
    clock.mockReturnValue(200_000)
    beacon.stop()
    serve()
    const recover = jest.mocked(recoverCheckedAdmission)
    const idle = async (txid: string) => {
      step.mockImplementationOnce(async (_client, _descriptor, options) => {
        options?.onIdle?.({ ...snapshot, outpoint: { txid, vout: 0 } })
        return { action: 'waiting' }
      })
      await beacon.tick()
    }
    recover.mockResolvedValueOnce(undefined)
    await idle(snapshot.outpoint.txid)
    await idle(snapshot.outpoint.txid)
    expect(recover).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(260_000)
    recover.mockResolvedValueOnce(undefined)
    await idle(snapshot.outpoint.txid)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(await receipts.admissionHeld(id)).toBe(true)
    recover.mockResolvedValueOnce([receipt]).mockResolvedValueOnce([receipt])
    jest.spyOn(receipts, 'save').mockRejectedValueOnce(new Error('disk full'))
    await expect(idle(receipt.txid)).rejects.toThrow('disk full')
    expect(await receipts.admissionHeld(id)).toBe(true)
    expect(await receipts.receipt(receipt.orderTxid)).toBeUndefined()
    clock.mockReturnValue(265_001)
    await idle(receipt.txid)
    expect(recover).toHaveBeenLastCalledWith(expect.anything(), descriptor,
      expect.objectContaining({ outpoint: { txid: receipt.txid, vout: 0 } }), 100_000)
    expect(await receipts.admissionHeld(id)).toBe(false)
    expect(await receipts.receipt(receipt.orderTxid)).toEqual(receipt)
    beacon.stop()
    serve()
    expect((await beacon.state()).status).toBe('ready')
  })

  it.each([false, true])('recovers checked admission independently of a refund scan (scanFails=%s)', async scanFails => {
    const asset = descriptor.controlAssetId
    const rejectedAt = 100_000
    const idle = { ...snapshot, outpoint: { txid: receipt.txid, vout: 0 }, readyForOperations: true }
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    await receipts.setAdmissionHeld(asset, true, { rejectedAt })
    adapter.read.mockResolvedValue(idle)
    expect(await beacon.state(true)).toMatchObject({ admissionPause: 'unsupported-proof', admissionRejectedAt: rejectedAt })
    expect(await receipts.rejectedBatch(asset)).toBeUndefined()

    const refund = deferred<void>()
    const refundError = new Error('Unrelated order scan failed')
    const refunded = jest.fn()
    const recover = jest.mocked(recoverCheckedAdmission).mockResolvedValueOnce([receipt])
    const step = jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onIdle?.(idle)
      await refund.pending
      if (scanFails) throw refundError
      refunded()
      return { action: 'refunded', txid: '41'.repeat(32) }
    })
    jest.useFakeTimers()
    const turn = beacon.tick().catch(error => error)
    try {
      await jest.advanceTimersByTimeAsync(0)
      if (scanFails) {
        refund.resolve()
        expect(await turn).toBe(refundError)
      } else {
        expect(await beacon.tick()).toBe(false)
        expect(refunded).not.toHaveBeenCalled()
      }
      expect(step).toHaveBeenCalledTimes(1)
      expect(recover).toHaveBeenCalledWith(expect.anything(), descriptor, idle, rejectedAt)
      expect(await receipts.receipt(receipt.orderTxid)).toEqual(receipt)
      expect(await receipts.admissionHeld(asset)).toBe(false)
      expect((await beacon.state(true)).admissionPause).toBeUndefined()
      if (!scanFails) {
        refund.resolve()
        expect(await turn).toBe(true)
        expect(refunded).toHaveBeenCalledTimes(1)
      }
    } finally {
      refund.resolve()
      await turn
      recover.mockReset()
      jest.useRealTimers()
    }
  })

  it('preserves a newer admission rejection while replaying an older checked settlement', async () => {
    const asset = descriptor.controlAssetId
    const rejectedAt = 100_000
    const nextRejection = 200_001
    const idle = { ...snapshot, outpoint: { txid: receipt.txid, vout: 0 }, readyForOperations: true }
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    await receipts.setAdmissionHeld(asset, true, { rejectedAt })
    const gate = new OperatorProofGate()
    serve(undefined, gate)
    adapter.read.mockResolvedValue(idle)
    const replay = deferred<FlipReceipt[]>()
    const submit = deferred<void>()
    const rejected = deferred<void>()
    const recover = jest.mocked(recoverCheckedAdmission).mockReturnValueOnce(replay.pending)
    jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onIdle?.(idle)
      await submit.pending
      options?.onAdmissionProof?.('rejected')
      rejected.resolve()
      return { action: 'waiting' }
    })
    jest.useFakeTimers()
    jest.setSystemTime(200_000)
    const turn = beacon.tick().catch(error => error)
    try {
      await jest.advanceTimersByTimeAsync(0)
      expect(recover).toHaveBeenCalledWith(expect.anything(), descriptor, idle, rejectedAt)
      jest.setSystemTime(nextRejection)
      submit.resolve()
      await rejected.pending
      expect(await receipts.admissionRejectedAt(asset)).toBe(nextRejection)
      replay.resolve([receipt])
      expect(await turn).toBe(false)
      expect(await receipts.admissionHeld(asset)).toBe(true)
      expect(await receipts.admissionRejectedAt(asset)).toBe(nextRejection)
      expect(await beacon.state(true)).toMatchObject({ admissionPause: 'unsupported-proof', admissionRejectedAt: nextRejection })
      expect(gate.status().lastRejectedAtMs).toBe(nextRejection)
    } finally {
      submit.resolve()
      replay.resolve([receipt])
      await turn
      recover.mockReset()
      jest.useRealTimers()
    }
  })

  it('requires all local histories and a check newer than every operator rejection, even after restart', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(50_000)
    const proofs = new OperatorProofGate(['primary', 'north'])
    proofs.restored('north', 0)
    expect(() => proofs.assertCurrent(49_000)).toThrow('every pool')
    proofs.restored('primary', 0)
    expect(proofs.accepts(49_000)).toBe(true)
    beacon.stop()
    serve(undefined, proofs)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onAdmissionProof?.('rejected')
      return { action: 'refunded' }
    })
    await beacon.tick()
    expect(proofs.accepts(49_000)).toBe(false)
    expect(await receipts.lastRejection()).toBe(50_000)
    await receipts.recordRejection(40_000)
    const restarted = new OperatorProofGate(['primary'])
    restarted.restored('primary', await receipts.lastRejection())
    clock.mockReturnValue(60_000)
    expect(restarted.accepts(50_000)).toBe(false)
    expect(restarted.accepts(51_000)).toBe(true)
    expect(restarted.accepts(61_000)).toBe(false)
    clock.mockReturnValue(951_001)
    expect(restarted.accepts(51_000)).toBe(false)
  })

  it('isolates proof rejections by drand chain and waits for every lane to restore', () => {
    jest.spyOn(Date, 'now').mockReturnValue(50_000)
    const proofs = new OperatorProofGate(['historical', 'fresh'])
    proofs.restored('historical', 45_000, 'historical-batch')
    expect(proofs.accepts(49_000, 'evmnet')).toBe(false)
    proofs.restored('fresh', 0, undefined, 'evmnet')
    expect(proofs.accepts(49_000, 'evmnet')).toBe(true)
    expect(proofs.accepts(49_000)).toBe(false)
    proofs.reject('evmnet-batch', true, 'evmnet')
    expect(proofs.status()).toEqual({ complete: true, rejectedBatches: 2, lastRejectedAtMs: 50_000 })
    expect(proofs.chainStatus()).toEqual({ complete: true, rejectedBatches: 1, lastRejectedAtMs: 45_000 })
    expect(proofs.chainStatus('evmnet')).toEqual({ complete: true, rejectedBatches: 1, lastRejectedAtMs: 50_000 })
    proofs.recovered('historical-batch')
    expect(proofs.accepts(49_000)).toBe(true)
    expect(proofs.accepts(49_000, 'evmnet')).toBe(false)
  })

  it('only reopens an idle guarded pool after a fresh indexed proof without admitting another wager', async () => {
    const gate = new OperatorProofGate()
    beacon.stop()
    serve(undefined, gate)
    const route = '/api/admin/beacon/resume'
    const quicknetCheck = 'aa'.repeat(32) + ':0'
    const resume = () => request(app).post(route).send({ quicknetCheck })
    const check = jest.mocked(assertRecentQuicknetCheck)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(50_000)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    await receipts.setAdmissionHeld(descriptor.controlAssetId, true)
    adapter.read.mockResolvedValue({ ...snapshot, readyForOperations: true })
    await request(publicApi).post(route).send({ quicknetCheck }).expect(404)
    expect((await beacon.state(true)).admissionRejectedAt).toBe(50_000)
    check.mockRejectedValueOnce(new Error('private receipt error'))
    await resume().expect(503).expect(({ text }) => expect(text).not.toContain('private receipt error'))
    clock.mockReturnValue(70_000)
    check.mockResolvedValueOnce(49_000)
    await resume().expect(409)
    adapter.read.mockResolvedValue({ ...snapshot, phase: 'funded', readyForOperations: true })
    check.mockResolvedValueOnce(58_000)
    await resume().expect(409)
    adapter.read.mockResolvedValue({ ...snapshot, readyForOperations: true })
    expect(await receipts.admissionHeld(descriptor.controlAssetId)).toBe(true)
    gate.reject('another-vault', true)
    clock.mockReturnValue(80_000)
    check.mockResolvedValueOnce(79_000)
    await resume().expect(409)
    gate.recovered('another-vault')
    check.mockResolvedValueOnce(59_000)
    await resume().expect(409)
    check.mockResolvedValueOnce(79_000)
    await resume().expect(200, { resumed: true })
    expect(check).toHaveBeenLastCalledWith(expect.anything(), quicknetCheck, undefined)
    expect(await receipts.admissionHeld(descriptor.controlAssetId)).toBe(false)
    const marker = { outpoint: quicknetCheck, rejectedAt: 50_000, fundedAt: 79_000, resumedAt: 80_000 }
    expect(await beacon.state()).toMatchObject({ status: 'ready', admissionRecovery: marker })
    expect(executeBeaconStep).not.toHaveBeenCalled()
    await resume().expect(409)
    beacon.stop()
    serve(undefined, gate)
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body.admissionRecovery).toEqual(marker)
      expect(body.admissionRejectedAt).toBeUndefined()
    })
    clock.mockReturnValue(81_000)
    jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onAdmissionProof?.('rejected')
      return { action: 'refunded' }
    })
    await beacon.tick()
    const paused = await beacon.state(true)
    expect(paused.admissionRejectedAt).toBe(81_000)
    expect(paused.admissionRecovery).toBeUndefined()
    expect(await receipts.admissionRecovery(descriptor.controlAssetId)).toBeUndefined()
  })

  it('resumes with a fresh indexed proof funded between keeper restart and the first hold read', async () => {
    const asset = descriptor.controlAssetId
    const outpoint = 'aa'.repeat(32) + ':0'
    const check = jest.mocked(assertRecentQuicknetCheck)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(130_000)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    await receipts.setAdmissionHeld(asset, true, { rejectedAt: 100_000 })
    adapter.read.mockResolvedValue({ ...snapshot, readyForOperations: true })
    const sibling = '22'.repeat(32) + ':0'
    const gate = new OperatorProofGate(['primary', 'north'])
    gate.restored('primary', await receipts.lastRejection())
    gate.restored('north', 0)
    beacon.stop()
    serve(undefined, gate)
    clock.mockReturnValue(200_000)

    const resume = () => request(app).post('/api/admin/beacon/resume').send({ quicknetCheck: outpoint })
    expect(await beacon.state(true)).toMatchObject({ status: 'paused', admissionRejectedAt: 100_000 })
    for (const fundedAt of [100_000, 129_999, 130_000]) {
      check.mockResolvedValueOnce(fundedAt)
      await resume().expect(409)
    }
    gate.restored('north', 135_000, sibling)
    check.mockResolvedValueOnce(140_000)
    await resume().expect(409)
    gate.recovered(sibling)
    for (const fundedAt of [132_000, 135_000]) {
      check.mockResolvedValueOnce(fundedAt)
      await resume().expect(409)
    }
    expect(await receipts.admissionHeld(asset)).toBe(true)

    check.mockResolvedValueOnce(140_000)
    await resume().expect(200, { resumed: true })
    const recovery = { outpoint, rejectedAt: 100_000, fundedAt: 140_000, resumedAt: 200_000 }
    expect(await receipts.admissionRecovery(asset)).toEqual(recovery)
    expect((await beacon.state(true)).admissionRecovery).toEqual(recovery)
    expect(executeBeaconStep).not.toHaveBeenCalled()
    clock.mockRestore()
  })

  it('requires an indexed proof after observing a restored hold with no saved rejection time', async () => {
    const asset = descriptor.controlAssetId
    const outpoint = 'aa'.repeat(32) + ':0'
    const check = jest.mocked(assertRecentQuicknetCheck)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(200_000)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    await receipts.setAdmissionHeld(asset, true)
    adapter.read.mockResolvedValue({ ...snapshot, readyForOperations: true })
    expect(await beacon.state(true)).toMatchObject({ status: 'paused', admissionRejectedAt: 200_000 })
    clock.mockReturnValue(210_000)

    const resume = () => request(app).post('/api/admin/beacon/resume').send({ quicknetCheck: outpoint })
    check.mockResolvedValueOnce(199_000)
    await resume().expect(409)
    expect(await receipts.admissionHeld(asset)).toBe(true)
    check.mockResolvedValueOnce(201_000)
    await resume().expect(200, { resumed: true })
    expect(await receipts.admissionRecovery(asset)).toEqual({
      outpoint, rejectedAt: 200_000, fundedAt: 201_000, resumedAt: 210_000,
    })
    clock.mockRestore()
  })

  it.each([true, false])('replays another keeper’s exact settlement across restart (guarded=%s)', async guarded => {
    const gate = new OperatorProofGate()
    beacon.stop()
    serve(undefined, gate)
    const vault = guarded ? descriptor : { ...descriptor, beacon: setup.beacon }
    const failed = { txid: '23'.repeat(32), round: receipt.round }
    const funded = { ...snapshot, phase: 'funded', outpoint: { txid: failed.txid, vout: 0 },
      batch: { round: failed.round, ticketsHex: receipt.ticketHex } }
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(vault)
    adapter.read.mockResolvedValue(funded)
    const step = jest.mocked(executeBeaconStep)
    for (const outcome of ['unsupported-proof', 'submission-failed'] as const) {
      step.mockImplementationOnce(async (_client, _descriptor, options) => {
        options?.onSettlement?.({ ...failed, vout: 0, outcome })
        return { action: 'refunded' }
      })
      await beacon.tick()
    }
    expect(() => gate.assertCurrent(Date.now())).toThrow('rejected Quicknet batch')
    const pause = guarded ? 'unsupported-proof' : 'recovery-only'
    expect(await beacon.state(true)).toMatchObject({ admissionPause: pause, rejectedBatch: failed })
    beacon.stop()
    serve()
    adapter.read.mockResolvedValue(undefined)
    expect(await beacon.state(true)).toMatchObject({ status: 'unavailable', admissionPause: pause, rejectedBatch: failed })
    adapter.read.mockResolvedValue({ ...snapshot, readyForOperations: true })
    const recover = jest.mocked(recoverIndexedBeaconBatch)
    expect(await beacon.state(true)).toMatchObject({ admissionPause: pause, rejectedBatch: failed })
    expect(await beacon.resumeAdmissions('aa'.repeat(32) + ':0')).toBe(false)
    expect(assertRecentQuicknetCheck).not.toHaveBeenCalled()
    const idle = () => step.mockImplementationOnce(async (_client, _descriptor, options) => {
      expect(options?.recoveryOnly).toBe(true)
      options?.onIdle?.(snapshot)
      return { action: 'waiting' }
    })
    idle()
    recover.mockResolvedValueOnce(undefined)
    await beacon.tick()
    expect(recover).toHaveBeenLastCalledWith(expect.anything(), vault, snapshot, failed)
    expect(await beacon.state(true)).toMatchObject({ admissionPause: pause, rejectedBatch: failed, recent: [] })
    beacon.stop()
    const restarted = new OperatorProofGate(['primary'])
    restarted.restored('primary', await receipts.lastRejection(), vault.controlAssetId)
    serve(undefined, restarted)
    expect(() => restarted.assertCurrent(Date.now())).toThrow('rejected Quicknet batch')
    idle()
    recover.mockResolvedValueOnce([receipt])
    await beacon.tick()
    expect(await receipts.admissionHeld(vault.controlAssetId)).toBe(!guarded)
    expect(() => restarted.assertCurrent(0)).toThrow('after the last operator rejection')
    beacon.stop()
    serve()
    const state = await beacon.state()
    expect(state).not.toHaveProperty('rejectedBatch', expect.anything())
    expect(state.admissionPause).toBe(guarded ? undefined : 'recovery-only')
    expect(state.recent).toEqual([receipt])
  })

  it.each([
    { guarded: true, failRefund: false },
    { guarded: false, failRefund: false },
    { guarded: false, failRefund: true },
  ])('replays an indexed settlement independent of refunds (guarded=$guarded, failRefund=$failRefund)', async ({ guarded, failRefund }) => {
    const vault = guarded ? descriptor : { ...descriptor, beacon: setup.beacon }
    const failed = { txid: '23'.repeat(32), round: receipt.round }
    const renewed = { ...failed, txid: '24'.repeat(32), vout: 0 }
    const idle = { ...snapshot, outpoint: { txid: receipt.txid, vout: 0 }, readyForOperations: true }
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(vault)
    await receipts.setAdmissionHeld(vault.controlAssetId, true, failed)
    const gate = new OperatorProofGate(['primary'])
    gate.restored('primary', 0, vault.controlAssetId)
    beacon.stop()
    serve(undefined, gate)

    const step = jest.mocked(executeBeaconStep)
    step.mockImplementationOnce(async (_client, _descriptor, options) => {
      expect(options?.recoveryOnly).toBe(true)
      options?.onSettlement?.({ ...renewed, outcome: 'unsupported-proof' })
      return { action: 'waiting' }
    })
    await beacon.tick()
    expect(await receipts.rejectedBatch(vault.controlAssetId)).toEqual(failed)
    expect(gate.status().rejectedBatches).toBe(1)

    adapter.read.mockResolvedValue(idle)
    const recover = jest.mocked(recoverIndexedBeaconBatch)
    recover.mockResolvedValueOnce([receipt])
    const entered = deferred<void>(), refund = deferred<void>()
    const refundError = new Error('Unrelated order refund failed')
    step.mockImplementationOnce(async (_client, _descriptor, options) => {
      expect(options?.recoveryOnly).toBe(true)
      options?.onIdle?.(idle)
      entered.resolve()
      await refund.pending
      if (failRefund) throw refundError
      return { action: 'waiting' }
    })
    jest.useFakeTimers()
    const turn = beacon.tick().catch(error => error)
    try {
      await entered.pending
      if (failRefund) {
        refund.resolve()
        expect(await turn).toBe(refundError)
      } else {
        expect(await beacon.tick()).toBe(false)
        expect(step).toHaveBeenCalledTimes(2)
      }
      await jest.advanceTimersByTimeAsync(0)
      expect(recover).toHaveBeenCalledTimes(1)
      expect(recover).toHaveBeenCalledWith(expect.anything(), vault, idle, failed)
      expect(await receipts.receipt(receipt.orderTxid)).toEqual(receipt)
      expect(await receipts.rejectedBatch(vault.controlAssetId)).toBeUndefined()
      expect(gate.status().rejectedBatches).toBe(0)
      expect((await beacon.state(true)).admissionPause).toBe(guarded ? undefined : 'recovery-only')
    } finally {
      refund.resolve()
      await turn
      jest.useRealTimers()
    }
  })

  describe('Elastic game receipts', () => {
    const vault: PoolGameDescriptor = {
      ...descriptor, controlAssetId: '11'.repeat(32) + '0200', shareAssetId: '11'.repeat(32) + '0100',
      beacon: { ...descriptor.beacon, drand: 'evmnet', atomicLiquidity: 1, directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1 },
    }
    const funded: PoolGameSnapshot = { ...snapshot, phase: 'funded', outpoint: { txid: receipt.orderTxid, vout: 0 },
      batch: { round: receipt.round, ticketsHex: receipt.ticketHex } }
    async function openGame(lane: PoolGameDescriptor) {
      await pool.beginBootstrap(setup)
      await pool.finishBootstrap(lane)
    }

    it.each([
      ['idle', vault], ['funded', vault],
      ['idle', { ...vault, controlAssetId: '11'.repeat(32) + '0500' }],
      ['funded', { ...vault, controlAssetId: '11'.repeat(32) + '0500' }],
    ] as const)('backfills an externally settled wager without blocking the next %s tick (case %#)', async (phase, lane) => {
      await openGame(lane)
      const step = jest.mocked(executeBeaconStep)
      const replay = deferred<FlipReceipt>()
      const recover = jest.mocked(recoverBeaconReceipt).mockReturnValueOnce(replay.pending)
      const renewed = { ...funded, outpoint: { txid: 'ba'.repeat(32), vout: 0 } }
      const next = phase === 'idle' ? snapshot : { ...snapshot, phase, batch: { round: receipt.round + 1, ticketsHex: receipt.ticketHex } }
      step.mockImplementationOnce(async (_client, _descriptor, options) => {
        options?.onFunded?.(funded)
        return { action: 'waiting' }
      }).mockImplementationOnce(async (_client, _descriptor, options) => {
        options?.onFunded?.(renewed)
        throw new Error('VTXO_ALREADY_SPENT')
      })
      await beacon.tick()
      await expect(beacon.tick()).rejects.toThrow('VTXO_ALREADY_SPENT')
      expect(recover).not.toHaveBeenCalled()
      for (let i = 0; i < 2; i++) {
        step.mockImplementationOnce(async (_client, _descriptor, options) => {
          if (phase === 'idle') options?.onIdle?.(next)
          else options?.onFunded?.(next)
          return { action: 'waiting' }
        })
        expect(await beacon.tick()).toBe(false)
      }
      expect(recover).toHaveBeenCalledTimes(1)
      expect(recover).toHaveBeenCalledWith(expect.anything(), lane, funded.outpoint.txid, expect.any(Function), expect.any(Function))
      expect(recoverIndexedBeaconBatch).not.toHaveBeenCalled()
      expect((await beacon.state()).recent).toEqual([])
      replay.resolve(receipt)
      await new Promise(resolve => setImmediate(resolve))
      expect((await beacon.state()).recent).toEqual([receipt])
      expect(await receipts.admissionHeld(lane.controlAssetId)).toBe(false)
    })

    it('never replays a settlement the keeper already saved', async () => {
      await openGame(vault)
      jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
        options?.onFunded?.(funded)
        return { action: 'settled', txid: receipt.txid, receipts: [receipt] }
      }).mockImplementationOnce(async (_client, _descriptor, options) => {
        options?.onIdle?.(snapshot)
        return { action: 'waiting' }
      })
      expect(await beacon.tick()).toBe(true)
      expect(await beacon.tick()).toBe(false)
      expect(recoverIndexedBeaconBatch).not.toHaveBeenCalled()
      expect(recoverBeaconReceipt).not.toHaveBeenCalled()
      expect(await receipts.recent()).toEqual([receipt])
    })
  })

  it('replays a rejected batch after missing the idle interval without clearing the next rejection', async () => {
    const asset = descriptor.controlAssetId
    const failed = { txid: '23'.repeat(32), round: receipt.round }
    const gate = new OperatorProofGate(['primary'])
    gate.restored('primary', 100_000, asset)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    await receipts.setAdmissionHeld(asset, true, failed)
    serve(undefined, gate)
    const recover = jest.mocked(recoverIndexedBeaconBatch)
    const step = jest.mocked(executeBeaconStep)
    const observe = (round: number, reject = false) => {
      const current = { ...snapshot, phase: 'funded' as const, batch: { round, ticketsHex: receipt.ticketHex } }
      adapter.read.mockResolvedValue(current)
      step.mockImplementationOnce(async (_client, _descriptor, options) => {
        options?.onFunded?.(current)
        if (reject) options?.onSettlement?.({ ...current.outpoint, round, outcome: 'unsupported-proof' })
        return { action: 'waiting' }
      })
      return beacon.tick()
    }
    await observe(failed.round)
    expect(recover).not.toHaveBeenCalled()
    const replay = deferred<FlipReceipt[]>()
    recover.mockReturnValueOnce(replay.pending)
    const later = failed.round + 1
    const turn = observe(later, true)
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(recover).toHaveBeenCalledWith(expect.anything(), descriptor,
        expect.objectContaining({ batch: expect.objectContaining({ round: later }) }), failed)
    } finally { replay.resolve([receipt]); await turn }
    const next = { txid: snapshot.outpoint.txid, round: later }
    expect(await receipts.rejectedBatch(asset)).toEqual(next)
    expect((await beacon.state(true)).rejectedBatch).toEqual(next)
    expect(gate.status().rejectedBatches).toBe(1)
  })

  it.each([true, false])('does not release a newer stored batch after replaying old receipts (guarded=%s)', async guarded => {
    const vault = guarded ? descriptor : { ...descriptor, beacon: setup.beacon }
    const asset = vault.controlAssetId
    const original = { txid: '23'.repeat(32), round: receipt.round }
    const replacement = { txid: '42'.repeat(32), round: receipt.round + 1 }
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(vault)
    await receipts.setAdmissionHeld(asset, true, original)
    const gate = new OperatorProofGate()
    gate.reject(asset, true)
    serve(undefined, gate)
    const idle = () => jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onIdle?.(snapshot)
      return { action: 'waiting' }
    })
    idle()
    const replay = jest.mocked(recoverIndexedBeaconBatch)
    replay.mockImplementationOnce(async () => {
      await receipts.setAdmissionHeld(asset, true, replacement)
      return [receipt]
    })
    await beacon.tick()
    expect(await receipts.receipt(receipt.orderTxid)).toEqual(receipt)
    expect(await receipts.rejectedBatch(asset)).toEqual(replacement)
    expect((await beacon.state(true)).rejectedBatch).toEqual(replacement)
    expect(gate.status().rejectedBatches).toBe(1)
    idle()
    replay.mockResolvedValueOnce(undefined)
    await beacon.tick()
    expect(replay).toHaveBeenLastCalledWith(expect.anything(), vault, snapshot, replacement)
  })

  it.each(['beacon_admission_holds', 'beacon_last_rejection'])('retries the whole refusal after a failed write to %s', async table => {
    const gate = new OperatorProofGate()
    serve(undefined, gate)
    const asset = descriptor.controlAssetId
    const clock = jest.spyOn(Date, 'now').mockReturnValue(200_000)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    await receipts.recordRejection(150_000)
    const batch = { txid: '23'.repeat(32), round: receipt.round }
    db.exec(`CREATE TRIGGER broken_journal BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk error'); END`)
    const step = jest.mocked(executeBeaconStep)
    step.mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onSettlement?.({ ...batch, vout: 0, outcome: 'unsupported-proof' })
      return { action: 'refunded' }
    })
    await expect(beacon.tick()).resolves.toBe(true)
    expect(gate.status().rejectedBatches).toBe(1)
    expect(await beacon.state(true)).toMatchObject({ rejectedBatch: batch, admissionPause: 'unsupported-proof' })
    expect(await receipts.admissionHeld(asset)).toBe(false)
    expect(await receipts.lastRejection()).toBe(150_000)
    db.exec('DROP TRIGGER broken_journal')
    clock.mockReturnValue(500_000)
    step.mockResolvedValueOnce({ action: 'waiting' })
    await beacon.tick()
    expect(await receipts.rejectedBatch(asset)).toEqual(batch)
    expect(await receipts.lastRejection()).toBe(200_000)
    expect(await receipts.clearReplayedBatch(asset, batch, false)).toBe(true)
    expect(await receipts.lastRejection()).toBe(200_000)
  })

  it('updates the last refusal without replacing the original rejected output after renewal', async () => {
    const gate = new OperatorProofGate()
    serve(undefined, gate)
    const asset = descriptor.controlAssetId
    const clock = jest.spyOn(Date, 'now').mockReturnValue(100_000)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const initial = { txid: '23'.repeat(32), round: receipt.round }
    for (const [txid, at] of [[initial.txid, 100_000], ['45'.repeat(32), 200_000]] as const) {
      clock.mockReturnValue(at)
      jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
        options?.onSettlement?.({ txid, vout: 0, round: initial.round, outcome: 'unsupported-proof' })
        return { action: 'waiting' }
      })
      await beacon.tick()
      expect(await receipts.rejectedBatch(asset)).toEqual(initial)
      expect(await receipts.lastRejection()).toBe(at)
    }
  })

  it('retains the operator block until both receipt and hold writes succeed', async () => {
    const asset = descriptor.controlAssetId
    const failed = { txid: '24'.repeat(32), round: receipt.round }
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    await receipts.setAdmissionHeld(asset, true, failed)
    const gate = new OperatorProofGate()
    gate.reject(asset, true)
    serve(undefined, gate)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(120_000)
    db.exec("CREATE TRIGGER blocked_close BEFORE DELETE ON beacon_admission_holds BEGIN SELECT RAISE(ABORT, 'write failed'); END")
    const replay = jest.mocked(recoverIndexedBeaconBatch)
    const attempt = () => {
      jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
        options?.onIdle?.(snapshot)
        return { action: 'waiting' }
      })
      replay.mockResolvedValueOnce([receipt])
      return beacon.tick()
    }
    await expect(attempt()).rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT_TRIGGER', message: 'write failed' })
    expect(await receipts.rejectedBatch(asset)).toEqual(failed)
    expect((await beacon.state(true)).rejectedBatch).toEqual(failed)
    expect(gate.status().rejectedBatches).toBe(1)
    expect(await receipts.receipt(receipt.orderTxid)).toEqual(receipt)
    db.exec('DROP TRIGGER blocked_close')
    clock.mockReturnValue(126_000)
    await attempt()
    expect(await receipts.admissionHeld(asset)).toBe(false)
    expect(gate.status().rejectedBatches).toBe(0)
    expect(await receipts.recent()).toEqual([receipt])
  })

  it('keeps a failed unguarded vault in recovery even after settlement and restart', async () => {
    const original = { ...descriptor, beacon: setup.beacon }
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(original)
    const step = jest.mocked(executeBeaconStep)
    step.mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onSettlement?.({ ...snapshot.outpoint, round: 45, outcome: 'unsupported-proof', issue: 'unsupported-proof' })
      return { action: 'refunded' }
    })
    await beacon.tick()
    beacon.stop()
    serve()
    step.mockImplementationOnce(async (_client, _descriptor, options) => {
      expect(options?.recoveryOnly).toBe(true)
      return { action: 'settled', receipts: [receipt] }
    })
    expect(await beacon.tick()).toBe(true)
    expect(await beacon.receipt(receipt.orderTxid)).toEqual({ status: 'settled', receipt })
    expect(await beacon.state()).toMatchObject({ status: 'paused', admissionPause: 'recovery-only', snapshot })
    await request(app).post('/api/admin/beacon/resume').send({ quicknetCheck: 'ab'.repeat(32) + ':0' }).expect(409)
    expect(assertRecentQuicknetCheck).not.toHaveBeenCalled()
    expect(await receipts.admissionHeld(descriptor.controlAssetId)).toBe(true)
    expect(maintain).toHaveBeenCalled()
  })

  it('keeps a submitted draw pending until indexed and tolerates missing diagnostics', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const funded = { ...snapshot, phase: 'funded', batch: { round: 34757129, ticketsHex: receipt.ticketHex } }
    adapter.read.mockResolvedValue(funded)
    const observe = (outcome: 'submitted' | 'build-failed') => jest.mocked(executeBeaconStep)
      .mockImplementationOnce(async (_client, _descriptor, options) => {
        options?.onSettlement?.({ ...funded.outpoint, round: funded.batch.round, outcome })
        return { action: 'refunded', txid: receipt.txid }
      })
    observe('submitted')
    await expect(beacon.tick()).resolves.toBe(true)
    await request(app).get('/api/admin/beacon').expect(200).expect(({ body }) => {
      expect(body.settlementAttempts).toMatchObject({ count: 1, outcome: 'submitted' })
      expect(body.status).toBe('delayed')
      expect(body.recent).toEqual([])
    })
    db.exec('DROP TABLE beacon_settlement_attempts')
    observe('build-failed')
    await expect(beacon.tick()).resolves.toBe(true)
    beacon.stop()
    serve()
    await request(app).get('/api/admin/beacon').expect(200).expect(({ body }) => {
      expect(body.status).toBe('delayed')
      expect(body).not.toHaveProperty('settlementAttempts')
    })
  })

  it('reports an unavailable proof while letting the funded draw wait until its normal delay threshold', async () => {
    const attemptAt = Date.parse('2026-12-12T11:25:51Z')
    const now = jest.spyOn(Date, 'now').mockReturnValue(attemptAt)
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const funded = { ...snapshot, phase: 'funded', batch: { round: 34757129, ticketsHex: receipt.ticketHex } }
    adapter.read.mockResolvedValue(funded)
    jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onSettlement?.({ ...funded.outpoint, round: funded.batch.round, outcome: 'proof-unavailable', issue: 'proof-unavailable' })
      return { action: 'waiting' }
    })
    expect(await beacon.tick()).toBe(false)
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ status: 'busy', settlementIssue: 'proof-unavailable', settlementIssueAt: attemptAt / 1000 })
    })
    now.mockReturnValue(Date.parse('2026-12-12T11:26:03Z'))
    await request(publicApi).get('/api/beacon').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ status: 'delayed', settlementIssue: 'proof-unavailable', settlementIssueAt: attemptAt / 1000 })
    })
  })

  it('reports an unconfigured Arcade without bootstrapping a vault or starting a keeper', async () => {
    await request(app).get('/api/beacon').expect(200, {
      status: 'unconfigured', descriptor: null, snapshot: null, recent: [],
    })
    await request(app).get('/api/admin/beacon').expect(200, {
      status: 'unconfigured', bootstrapStatus: 'unconfigured', descriptor: null, snapshot: null, recent: [],
      executor: { status: 'disabled', watchCount: 0, lastRegisteredAt: null, nextAttemptAt: null },
    })
    expect(await beacon.tick()).toBe(false)
    expect(adapter.bootstrap).not.toHaveBeenCalled()
    expect(arkade.Arkade.connect).not.toHaveBeenCalled()
    expect(maintain).not.toHaveBeenCalled()
  })

  it.each([true, false])('distinguishes unresolved genesis from a verified setup without disclosing the journal (mixed=%s)', async mixed => {
    const policy = { ...descriptor.beacon, ...(mixed && { atomicLiquidity: 1 as const }) }
    await pool.beginBootstrap({ ...setup, beacon: policy })
    const genesis = { arkTxid: 'ab'.repeat(32), arkTx: 'private-transaction', checkpointTxs: ['private-checkpoint'],
      inputOutpoints: [{ txid: 'cd'.repeat(32), vout: 0 }], submitted: false }
    const save = () => pool.saveBootstrapJournal({ version: 1, optionsHash: 'unchanged', genesis })
    const status = async () => {
      const { body, text } = await request(app).get('/api/admin/beacon').expect(200)
      expect(body).toMatchObject({ status: 'initializing', batchedLiquidity: mixed })
      expect(text).not.toContain('private-')
      expect(text).not.toContain(genesis.arkTxid)
      return body
    }
    await save()
    const prepared = await status()
    expect(prepared.awaitingGenesisCheck).toBe(true)
    expect(prepared.reconcilingGenesis).toBeUndefined()
    genesis.submitted = true
    await save()
    const interrupted = await status()
    expect(interrupted.awaitingGenesisCheck).toBeUndefined()
    expect(interrupted.reconcilingGenesis).toBe(true)
    await pool.saveBootstrapJournal({ version: 1, optionsHash: 'unchanged',
      genesis: { ...genesis, finalizeCheckpointTxs: ['private-finalization'] } })
    const finalizing = await status()
    expect(finalizing.reconcilingGenesis).toBeUndefined()
    expect(finalizing.awaitingGenesisCheck).toBeUndefined()
  })

  it('passes the proof outpoint to funding without changing the saved plan or requiring it on replay', async () => {
    const quicknetCheck = 'ab'.repeat(32) + ':3'
    const route = '/api/admin/beacon/bootstrap'
    await request(app).post(route).send({ ...setup, quicknetCheck }).expect(200)
    expect(adapter.bootstrap).toHaveBeenCalledWith(expect.objectContaining({ quicknetCheck }), expect.anything())
    expect(JSON.parse((await pool.bootstrap())!.request_json)).not.toHaveProperty('quicknetCheck')
    await request(app).post(route).send(setup).expect(200)
    expect(adapter.bootstrap).toHaveBeenCalledTimes(1)
  })

  it('uses the dedicated initialization route and preserves the immutable fee policy', async () => {
    await request(app).post('/api/admin/beacon/bootstrap').send({ ...setup, minHouseEdgeBps: 101 }).expect(400)
    await request(app).post('/api/admin/beacon/bootstrap').send(setup).expect(200)
    expect(adapter.bootstrap).toHaveBeenCalledWith(
      { ...setup, beacon: descriptor.beacon, operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000 }, expect.anything(),
    )
    await request(app).post('/api/admin/beacon/bootstrap').send(setup).expect(200)
    await request(app).post('/api/admin/beacon/bootstrap').send({ ...setup, beacon: { ...setup.beacon, depositFeeBps: 99 } }).expect(409)
    await request(app).get('/api/admin/beacon').expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ status: 'ready', bootstrapStatus: 'ready', descriptor, snapshot })
    })
    expect(adapter.bootstrap).toHaveBeenCalledTimes(1)
    expect((await request(app).get('/api/beacon').expect(200)).body).toMatchObject({ status: 'ready', descriptor, snapshot })
  })

  it('persists the selected arcade policy and rejects unknown game versions before funding', async () => {
    const beacon = { ...setup.beacon, games: 2 as const, admissionProof: 1 as const }
    const arcade = { ...descriptor, beacon }
    adapter.bootstrap.mockResolvedValue({ descriptor: arcade, snapshot })
    const init = (games: unknown) => request(app).post('/api/admin/beacon/bootstrap')
      .send({ ...setup, beacon: { ...setup.beacon, games } })
    for (const invalid of [undefined, 1, 3, '2', null]) {
      const result = await init(invalid).expect(400)
      expect(result.body.error).toMatch(/Arcade vault fee policy is required/)
    }
    expect(adapter.bootstrap).not.toHaveBeenCalled()
    await request(app).post('/api/admin/beacon/bootstrap')
      .send({ ...setup, beacon: { ...beacon, redundant: true } }).expect(200)
    expect(adapter.bootstrap).toHaveBeenCalledWith(
      { ...setup, beacon, operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000 }, expect.anything(),
    )
    expect((await request(app).get('/api/beacon').expect(200)).body).toMatchObject({ status: 'ready', descriptor: arcade })
    const saved = await pool.bootstrap()
    expect(JSON.parse(saved!.request_json).beacon).toEqual(beacon)
    expect(JSON.parse(saved!.descriptor_json!).beacon).toEqual(beacon)
    await init(2).expect(200)
    expect(adapter.bootstrap).toHaveBeenCalledTimes(1)
  })

  it('binds atomic liquidity to checked admission and the original setup plan', async () => {
    const route = '/api/admin/beacon/bootstrap'
    const beacon = { ...setup.beacon, admissionProof: 1 as const, atomicLiquidity: 1 as const }
    await request(app).post(route).send({ ...setup, beacon: { ...setup.beacon, atomicLiquidity: 1 } }).expect(400)
    expect(adapter.bootstrap).not.toHaveBeenCalled()
    adapter.bootstrap.mockResolvedValue({ descriptor: { ...descriptor, beacon }, snapshot })
    await request(app).post(route).send({ ...setup, beacon }).expect(200)
    expect(adapter.bootstrap).toHaveBeenCalledWith(expect.objectContaining({ beacon }), expect.anything())
    expect(JSON.parse((await pool.bootstrap())!.request_json).beacon).toEqual(beacon)
    await request(app).post(route).send(setup).expect(409)
    await request(app).post(route).send({ ...setup, beacon }).expect(200)
    expect(adapter.bootstrap).toHaveBeenCalledTimes(1)
  })

  it('keeps the arcade selection and draw in latest and indexed receipts', async () => {
    const arcadeReceipt = { ...receipt, code: 128, roll: 63 }
    await receipts.save([arcadeReceipt])
    await request(app).get(`/api/beacon/receipts/${receipt.orderTxid}`).expect(200, {
      status: 'settled', receipt: arcadeReceipt,
    })
    expect(await receipts.recent()).toEqual([arcadeReceipt])
  })

  it('refunds an expired order while a vault renewal reserves the head', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const active = { operation_id: 'renewal' } as NonNullable<Awaited<ReturnType<typeof pool.activeRenewal>>>
    jest.spyOn(pool, 'activeRenewal').mockResolvedValue(active)
    jest.mocked(refundNextBeaconOrder).mockResolvedValueOnce({ action: 'refunded', txid: receipt.txid })

    expect(await beacon.tick()).toBe(true)
    expect(refundNextBeaconOrder).toHaveBeenCalledTimes(1)
    expect(refundNextBeaconOrder).toHaveBeenCalledWith(expect.anything(), descriptor, expect.anything())
    expect(executeBeaconStep).not.toHaveBeenCalled()
  })

  it('waits for detached renewal work even after the active tick returned', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const renewal = deferred<void>()
    maintain.mockReturnValueOnce(renewal.pending)
    jest.mocked(refundNextBeaconOrder).mockResolvedValueOnce({ action: 'waiting' })
    jest.useFakeTimers()
    try {
      const first = beacon.tick()
      await jest.advanceTimersByTimeAsync(1000)
      expect(await first).toBe(false)
      const finished = jest.fn()
      const ending = beacon.shutdown().then(finished)
      await jest.advanceTimersByTimeAsync(2000)
      expect(finished).not.toHaveBeenCalled()
      renewal.resolve()
      await ending
      expect(finished).toHaveBeenCalledTimes(1)
      beacon.start()
      await jest.advanceTimersByTimeAsync(6000)
      expect(await beacon.tick()).toBe(false)
      expect(maintain).toHaveBeenCalledTimes(1)
      expect(executeBeaconStep).not.toHaveBeenCalled()
    } finally { renewal.resolve(); jest.useRealTimers() }
  })

  it('keeps the journal open for asynchronous hold writes and retries a failed hold once on shutdown', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const released = deferred<void>()
    const attempt = { txid: snapshot.outpoint.txid, vout: 0, round: 45, outcome: 'unsupported-proof' as const }
    jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onSettlement?.(attempt)
      return { action: 'waiting' }
    })
    const record = jest.spyOn(receipts, 'recordSettlementAttempt').mockReturnValueOnce(released.pending)
    const persist = jest.spyOn(receipts, 'setAdmissionHeld').mockRejectedValueOnce(new Error('transient disk error'))
    await beacon.tick()
    const finished = jest.fn()
    const ending = beacon.shutdown().then(finished)
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(finished).not.toHaveBeenCalled()
      expect(record).toHaveBeenCalledTimes(1)
      expect(persist).toHaveBeenCalledTimes(1)
    } finally { released.resolve(); await ending }
    expect(persist).toHaveBeenCalledTimes(2)
    expect(await receipts.rejectedBatch(descriptor.controlAssetId)).toEqual({ txid: attempt.txid, round: attempt.round })
  })

  it('does not spend every available keeper turn waiting on a rejected batch inspection', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const failed = { txid: snapshot.outpoint.txid, round: receipt.round }
    await receipts.setAdmissionHeld(descriptor.controlAssetId, true, failed)
    maintain.mockImplementation(async () => { await new Promise(resolve => setTimeout(resolve, 2000)) })
    const step = jest.mocked(executeBeaconStep).mockResolvedValue({ action: 'waiting' })
    const refund = jest.mocked(refundNextBeaconOrder).mockResolvedValue({ action: 'waiting' })
    jest.spyOn(console, 'error').mockImplementation(() => {})
    let active = 0, peak = 0
    adapter.read.mockImplementation(async () => {
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setTimeout(resolve, 5900))
      active--
      throw new Error('Temporary inspection failure')
    })
    jest.useFakeTimers()
    try {
      beacon.start()
      await jest.advanceTimersByTimeAsync(30_000)
      expect(adapter.read.mock.calls.length).toBeGreaterThan(1)
      expect(peak).toBe(1)
      expect(step.mock.calls.length).toBeGreaterThan(1)
      expect(step.mock.calls.every(([, , options]) => options?.recoveryOnly)).toBe(true)
      expect(await receipts.rejectedBatch(descriptor.controlAssetId)).toEqual(failed)
    } finally {
      beacon.stop()
      await jest.advanceTimersByTimeAsync(7000)
      step.mockReset()
      refund.mockReset()
      jest.useRealTimers()
    }
  })

  it.each(['success', 'failure'])('gives the keeper a turn between repeated slow maintenance scans (%s)', async mode => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const step = jest.mocked(executeBeaconStep).mockResolvedValue({ action: 'waiting' })
    const refund = jest.mocked(refundNextBeaconOrder).mockResolvedValue({ action: 'waiting' })
    jest.spyOn(console, 'error').mockImplementation(() => {})
    let scanning = false
    const overlaps: boolean[] = []
    step.mockImplementation(async () => { overlaps.push(scanning); return { action: 'waiting' } })
    maintain.mockImplementation(async () => {
      scanning = true
      await new Promise(resolve => setTimeout(resolve, 6100))
      scanning = false
      if (mode === 'failure') throw new Error('Temporary head read failure')
    })
    jest.useFakeTimers()
    try {
      beacon.start()
      await jest.advanceTimersByTimeAsync(6100)
      expect(step).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(4100)
      expect(maintain).toHaveBeenCalledTimes(1)
      expect(step).toHaveBeenCalled()
      const first = step.mock.calls.length
      await jest.advanceTimersByTimeAsync(12_000)
      expect(maintain).toHaveBeenCalledTimes(2)
      expect(step.mock.calls.length).toBeGreaterThan(first)
      expect(overlaps.every(active => !active)).toBe(true)
      expect(refund).toHaveBeenCalled()
    } finally {
      beacon.stop()
      step.mockReset()
      refund.mockReset()
      jest.useRealTimers()
    }
  })

  it.each(['wallet', 'index'])('a stalled sponsor %s read cannot hold up settlement or reserve a coin later', async stalled => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const sponsor = { txid: '41'.repeat(32), vout: 0, value: 5000 }
    const blocked = deferred<void>()
    const reserveVtxos = jest.fn()
    const wallet = {
      getSpendableVtxos: async () => {
        if (stalled === 'wallet') await blocked.pending
        return [sponsor]
      },
      indexerProvider: { getVtxos: async () => {
        if (stalled === 'index') await blocked.pending
        return { vtxos: [sponsor] }
      } },
      reserveVtxos,
    } as unknown as Wallet
    const renew = jest.fn()
    const supervisor = new PoolService(pool, { ...makePoolAdapter(wallet), renew, read: async () => ({
      ...snapshot, phase: 'funded', expiresAt: Date.now() + 500_000, expiresAtHeight: null, requiredLifetimeSeconds: 2400,
    }) })
    beacon = new BeaconService(wallet, pool, adapter, receipts, gate => supervisor.maintain(gate))
    const step = jest.mocked(executeBeaconStep).mockResolvedValueOnce({ action: 'settled', txid: receipt.txid, receipts: [receipt] })
    jest.mocked(refundNextBeaconOrder).mockResolvedValueOnce({ action: 'waiting' })
    jest.spyOn(console, 'error').mockImplementation(() => {})
    jest.useFakeTimers()
    try {
      const first = beacon.tick()
      await jest.advanceTimersByTimeAsync(7999)
      await first
      const claim = await pool.activeRenewal()
      expect(claim?.status).toBe('submitting')
      expect(step).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)
      expect(await pool.activeRenewal()).toBeUndefined()
      expect((await pool.operation(claim!.operation_id))?.status).toBe('rejected')
      expect(await beacon.tick()).toBe(true)
      expect(await receipts.receipt(receipt.orderTxid)).toEqual(receipt)
      blocked.resolve()
      await jest.advanceTimersByTimeAsync(0)
      expect(renew).not.toHaveBeenCalled()
      expect(reserveVtxos).not.toHaveBeenCalled()
    } finally {
      blocked.resolve()
      step.mockReset()
      await jest.advanceTimersByTimeAsync(0)
      jest.useRealTimers()
    }
  })

  it('charges expired sponsor reads until they return without leaving a renewal claim', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const lost = [deferred<undefined>(), deferred<undefined>()]
    const find = jest.fn().mockReturnValueOnce(lost[0].pending).mockReturnValueOnce(lost[1].pending)
      .mockRejectedValueOnce(new Error('Fresh discovery reached'))
    const renew = jest.fn()
    const reserve = jest.fn()
    const supervisor = new PoolService(pool, {
      ...makePoolAdapter({} as Wallet), renew, findRenewalSponsor: find, reserveRenewalSponsor: reserve,
      read: async () => ({ ...snapshot, expiresAt: Date.now() + 500_000, expiresAtHeight: null, requiredLifetimeSeconds: 2400 }),
    })
    jest.useFakeTimers()
    try {
      for (let i = 0; i < 2; i++) {
        const scan = expect(supervisor.maintain()).rejects.toThrow(/deadline/)
        await jest.advanceTimersByTimeAsync(8000)
        await scan
        expect(find.mock.calls[i][0].aborted).toBe(true)
        expect(await pool.activeRenewal()).toBeUndefined()
      }
      await expect(supervisor.maintain()).rejects.toThrow(/busy/)
      expect(find).toHaveBeenCalledTimes(2)
      expect(await pool.activeRenewal()).toBeUndefined()
      lost[0].resolve(undefined)
      await jest.advanceTimersByTimeAsync(0)
      await expect(supervisor.maintain()).rejects.toThrow('Fresh discovery reached')
      expect(find).toHaveBeenCalledTimes(3)
      expect(await pool.activeRenewal()).toBeUndefined()
      expect(reserve).not.toHaveBeenCalled()
      expect(renew).not.toHaveBeenCalled()
    } finally { lost[1].resolve(undefined); jest.useRealTimers() }
  })

  it.each(['prepared', 'replacement'])('cannot reserve or release a sponsor after a %s claim takes over', async mode => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const reserve = jest.fn()
    const renew = jest.fn()
    const candidate = deferred<void>()
    const started = deferred<void>()
    const supervisor = new PoolService(pool, {
      ...makePoolAdapter({} as Wallet), renew, reserveRenewalSponsor: reserve,
      read: async () => ({ ...snapshot, expiresAt: Date.now() + 500_000, expiresAtHeight: null, requiredLifetimeSeconds: 2400 }),
      findRenewalSponsor: async () => {
        started.resolve()
        await candidate.pending
        return { txid: receipt.txid, vout: 0 } as Awaited<ReturnType<PoolAdapter['findRenewalSponsor']>>
      },
    })
    const pending = supervisor.maintain()
    await started.pending
    const id = (await pool.activeRenewal())!.operation_id
    if (mode === 'prepared') {
      db.prepare("UPDATE arcade_renewals SET status='pending',renewal_journal_json='{}' WHERE operation_id=?").run(id)
    } else {
      expect(await pool.rejectUnpreparedRenewal(id)).toBe(true)
      expect(await pool.claimRenewal('replacement', snapshot.outpoint)).toBe(true)
    }
    candidate.resolve()
    await pending
    expect(reserve).not.toHaveBeenCalled()
    expect(renew).not.toHaveBeenCalled()
    expect(await pool.rejectUnpreparedRenewal(id)).toBe(false)
    expect(await pool.activeRenewal()).toMatchObject(mode === 'prepared'
      ? { operation_id: id, status: 'pending', renewal_journal_json: '{}' }
      : { operation_id: 'replacement', status: 'submitting' })
  })

  it('keeps the journal fence during the interval after a slow maintenance scan', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const scan = deferred<void>()
    maintain.mockReturnValueOnce(scan.pending)
    const cleanup = jest.mocked(refundNextBeaconOrder).mockResolvedValue({ action: 'waiting' })
    jest.useFakeTimers()
    try {
      const first = beacon.tick()
      await jest.advanceTimersByTimeAsync(6100)
      await first
      expect(await pool.claimRenewal('active', snapshot.outpoint)).toBe(true)
      db.prepare("UPDATE arcade_renewals SET status='pending',renewal_journal_json='{}' WHERE operation_id='active'").run()
      scan.resolve()
      await jest.advanceTimersByTimeAsync(2000)
      expect(await beacon.tick()).toBe(false)
      expect(maintain).toHaveBeenCalledTimes(1)
      expect(executeBeaconStep).not.toHaveBeenCalled()
      expect(cleanup).toHaveBeenCalledTimes(2)
    } finally { scan.resolve(); cleanup.mockReset(); jest.useRealTimers() }
  })

  it('keeps processing refunds during slow maintenance without starting another vault operation', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    let finish!: () => void
    maintain.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    jest.mocked(refundNextBeaconOrder).mockResolvedValue({ action: 'waiting' })
    jest.mocked(executeBeaconStep).mockResolvedValueOnce({ action: 'waiting' })
    jest.useFakeTimers()
    try {
      const first = beacon.tick()
      await jest.advanceTimersByTimeAsync(1000)
      expect(await first).toBe(false)
      await jest.advanceTimersByTimeAsync(5000)
      expect(await beacon.tick()).toBe(false)
      expect(maintain).toHaveBeenCalledTimes(1)
      expect(refundNextBeaconOrder).toHaveBeenCalledTimes(2)
      expect(executeBeaconStep).not.toHaveBeenCalled()
      finish()
      await jest.advanceTimersByTimeAsync(0)
      await beacon.tick()
      expect(executeBeaconStep).toHaveBeenCalledTimes(1)
    } finally { jest.useRealTimers() }
  })

  it('attempts an expired order refund even when vault maintenance fails', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const failure = new Error('Vault maintenance failed')
    maintain.mockRejectedValueOnce(failure)
    jest.mocked(refundNextBeaconOrder).mockResolvedValueOnce({ action: 'refunded', txid: receipt.txid })

    await expect(beacon.tick()).rejects.toBe(failure)
    expect(refundNextBeaconOrder).toHaveBeenCalledTimes(1)
    expect(refundNextBeaconOrder).toHaveBeenCalledWith(expect.anything(), descriptor, expect.anything())
    expect(executeBeaconStep).not.toHaveBeenCalled()
  })

  it('runs one executor at a time and stores the receipts by order identity', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    let entered!: () => void
    const executing = new Promise<void>(resolve => { entered = resolve })
    let settle!: () => void
    jest.mocked(executeBeaconStep).mockImplementationOnce(async () => {
      entered()
      await new Promise<void>(resolve => { settle = resolve })
      return { action: 'settled', txid: receipt.txid, receipts: [receipt] }
    })
    const first = beacon.tick()
    await executing
    expect(await beacon.tick()).toBe(false)
    settle()
    expect(await first).toBe(true)
    expect(maintain).toHaveBeenCalledTimes(1)
    expect(executeBeaconStep).toHaveBeenCalledTimes(1)
    await receipts.save([receipt])
    expect(await receipts.recent()).toEqual([receipt])
    await request(app).get(`/api/beacon/receipts/${receipt.orderTxid.toUpperCase()}`).expect(200, { status: 'settled', receipt })
    expect(recoverBeaconReceipt).not.toHaveBeenCalled()
  })

  it('keeps polling an empty lane while the operator reviews setup', async () => {
    jest.useFakeTimers()
    try {
      beacon.start()
      await jest.advanceTimersByTimeAsync(12_000)
      expect((await beacon.state(true)).status).toBe('unconfigured')
      await pool.beginBootstrap(setup)
      await pool.finishBootstrap(descriptor)
      expect((await beacon.state(true)).status).toBe('ready')
      expect(executeBeaconStep).not.toHaveBeenCalled()
    } finally { beacon.stop(); jest.useRealTimers() }
  })

  it('publishes the four latest keeper timings without exposing transaction contents', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const operator = {
      submitTx: jest.fn(async (arkTx: string, checkpoints: string[]) => ({
        arkTxid: Transaction.fromPSBT(base64.decode(arkTx)).id, signedCheckpointTxs: checkpoints,
      })),
      finalizeTx: jest.fn(async () => {}),
    }
    const wallet = { arkProvider: operator, indexerProvider: {} } as unknown as Wallet
    jest.mocked(arkade.Arkade.connect).mockImplementation(async options => ({ arkProvider: options.arkade } as arkade.Arkade))
    jest.spyOn(console, 'error').mockImplementation(() => {})
    beacon = new BeaconService(wallet, pool, adapter, receipts, maintain)
    const route = express().use(createBeaconRoutes(beacon))
    const ids: string[] = []
    jest.mocked(executeBeaconStep).mockImplementation(async client => {
      const tx = new Transaction({ version: 3 })
      const script = Uint8Array.from(Buffer.from(descriptor.operatorPayoutPkScript, 'hex'))
      tx.addInput({ txid: (ids.length + 1).toString(16).padStart(64, '0'), index: 0, witnessUtxo: { script, amount: 500n } })
      tx.addOutput({ script, amount: 500n })
      const psbt = base64.encode(tx.toPSBT())
      await client.arkProvider.submitTx!(psbt, [psbt])
      await client.arkProvider.finalizeTx!(tx.id, [psbt])
      ids.unshift(tx.id)
      return { action: 'admitted' }
    })
    for (let i = 0; i < 6; i++) expect(await beacon.tick()).toBe(true)
    const { body } = await request(route).get('/api/beacon').expect(200)
    expect(body.keeperTimings).toEqual(ids.slice(0, 4).map(txid => ({
      txid, submitMs: expect.any(Number), betweenMs: expect.any(Number),
      finalizeMs: expect.any(Number), totalMs: expect.any(Number),
    })))
  })

  it('wakes on indexed orders and keeps polling if the stream fails', async () => {
    const atomic = {
      ...descriptor,
      controlAssetId: asset.AssetId.create('11'.repeat(32), 0).toString(),
      shareAssetId: asset.AssetId.create('22'.repeat(32), 1).toString(),
      beacon: { ...descriptor.beacon, atomicLiquidity: 1 as const },
    }
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(atomic)
    const privateKey = new Uint8Array(32)
    privateKey[31] = 3
    const operatorKey = await SingleKey.fromPrivateKey(privateKey).xOnlyPublicKey()
    jest.mocked(arkade.Arkade.connect).mockResolvedValue({
      network: networks.regtest, operatorKey, operatorExitDelay: 1536n, serverExitDelay: 1536n,
    } as arkade.Arkade)
    const subscribeForScripts = jest.fn(async (_scripts: string[]) => 'orders').mockResolvedValueOnce('old-orders')
    const unsubscribeForScripts = jest.fn(async () => {})
    let send!: (event: SubscriptionResponse) => void
    const getSubscription = jest.fn(async function* (_id: string, signal: AbortSignal) {
      while (!signal.aborted) {
        const next = deferred<SubscriptionResponse | undefined>()
        const abort = () => next.resolve(undefined)
        signal.addEventListener('abort', abort, { once: true })
        send = next.resolve
        const event = await next.pending
        signal.removeEventListener('abort', abort)
        if (event) yield event
      }
    })
    const wallet = { indexerProvider: { subscribeForScripts, getSubscription, unsubscribeForScripts } } as unknown as Wallet
    beacon = new BeaconService(wallet, pool, adapter, receipts, maintain)
    const step = jest.mocked(executeBeaconStep).mockResolvedValue({ action: 'waiting' })
    const held = deferred<void>()
    const publish = (script?: string) => send({
      scripts: script ? [script] : [], spentVtxos: [], sweptVtxos: [],
      newVtxos: script ? [{ script } as SubscriptionResponse['newVtxos'][number]] : [],
    })
    jest.useFakeTimers()
    try {
      beacon.start()
      await jest.advanceTimersByTimeAsync(0)
      const [wager, liquidity] = subscribeForScripts.mock.calls[0][0]
      expect(subscribeForScripts.mock.calls[0][0]).toHaveLength(2)
      expect(wager).toMatch(/^5120[0-9a-f]{64}$/)
      expect(liquidity).not.toBe(wager)
      expect(step).toHaveBeenCalledTimes(1)
      publish()
      await jest.advanceTimersByTimeAsync(99)
      expect(step).toHaveBeenCalledTimes(1)

      step.mockImplementationOnce(async () => { await held.pending; return { action: 'waiting' } })
      publish(wager)
      await jest.advanceTimersByTimeAsync(100)
      expect(step).toHaveBeenCalledTimes(2)
      publish(liquidity)
      await jest.advanceTimersByTimeAsync(10)
      publish(wager)
      await jest.advanceTimersByTimeAsync(10)
      expect(step).toHaveBeenCalledTimes(2)
      held.resolve()
      await jest.advanceTimersByTimeAsync(100)
      expect(step).toHaveBeenCalledTimes(3)

      const replacement = { ...atomic, controlAssetId: asset.AssetId.create('aa'.repeat(32), 0).toString(), bootstrapTxid: 'cc'.repeat(32) }
      db.prepare('UPDATE arcade_bootstrap SET descriptor_json=? WHERE id=1').run(JSON.stringify(replacement))
      await jest.advanceTimersByTimeAsync(1000)
      expect(getSubscription.mock.calls[0][1].aborted).toBe(true)
      expect(unsubscribeForScripts).toHaveBeenCalledWith('old-orders')
      expect(subscribeForScripts.mock.calls[1][0]).toHaveLength(2)
      expect(subscribeForScripts.mock.calls[1][0]).not.toContain(wager)

      beacon.stop()
      await jest.advanceTimersByTimeAsync(0)
      expect(getSubscription.mock.calls[1][1].aborted).toBe(true)
      expect(unsubscribeForScripts).toHaveBeenCalledWith('orders')
      const calls = step.mock.calls.length
      await jest.advanceTimersByTimeAsync(15_000)
      expect(step).toHaveBeenCalledTimes(calls)

      subscribeForScripts.mockRejectedValueOnce(new Error('Indexer subscription unavailable'))
      beacon.start()
      await jest.advanceTimersByTimeAsync(1000)
      expect(subscribeForScripts).toHaveBeenCalledTimes(3)
      expect(getSubscription).toHaveBeenCalledTimes(2)
      expect(step).toHaveBeenCalledTimes(calls + 2)
      await jest.advanceTimersByTimeAsync(10_000)
      expect(subscribeForScripts).toHaveBeenCalledTimes(4)
      expect(getSubscription).toHaveBeenCalledTimes(3)
    } finally { held.resolve(); beacon.stop(); jest.useRealTimers() }
  })

  it('pauses only the stalled lane and renews watches while its original operation is unresolved', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const active = { id: '1', address: 'regtest', templateId: 'aa'.repeat(32) }
    const register = jest.mocked(registerBeaconRenewals)
    register.mockResolvedValueOnce({ idle: active, funded: active, orders: active, members: active })
      .mockResolvedValueOnce({ idle: active, funded: active, orders: active, members: active })
    serve({ publicUrl: 'https://executor.invalid', adminUrl: 'http://127.0.0.1:7088' })
    let release!: () => void
    const execute = jest.mocked(executeBeaconStep)
    execute.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve })
      return { action: 'waiting' }
    })
    jest.mocked(refundNextBeaconOrder).mockResolvedValue({ action: 'waiting' })
    jest.useFakeTimers()
    try {
      beacon.start()
      await jest.advanceTimersByTimeAsync(7999)
      expect((await beacon.state(true)).status).toBe('ready')
      expect(register).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(1)
      expect(await beacon.state(true)).toMatchObject({ status: 'paused', admissionPause: 'keeper-delayed' })
      expect(await receipts.admissionHeld(descriptor.controlAssetId)).toBe(false)
      jest.setSystemTime(Date.now() + 600000)
      await jest.advanceTimersByTimeAsync(2000)
      expect(register).toHaveBeenCalledTimes(2)
      expect(execute).toHaveBeenCalledTimes(1)
      release()
      await jest.advanceTimersByTimeAsync(0)
      expect((await beacon.state(true)).status).toBe('ready')
      expect((await beacon.state()).admissionPause).toBeUndefined()
    } finally { beacon.stop(); jest.useRealTimers() }
  })

  it.each(['wager', 'liquidity'] as const)('keeps the other refund queue running while a %s scan stalls across restart', async held => {
    await pool.beginBootstrap(setup)
    const atomic = { ...descriptor, beacon: { ...descriptor.beacon, atomicLiquidity: 1 as const } }
    await pool.finishBootstrap(atomic)
    jest.useFakeTimers()
    const execute = jest.mocked(executeBeaconStep).mockResolvedValue({ action: 'liquidity' })
    const pending = deferred<void>()
    const other = held === 'wager' ? 'liquidity' : 'wager'
    const cleanup = jest.mocked(refundNextBeaconOrder)
    const count = (kind: typeof held) => cleanup.mock.calls.filter(call => call[4] === kind).length
    cleanup.mockImplementation(async (_client, _vault, _retries, _signal, kind) => {
      if (kind === held) await pending.pending
      return { action: 'refunded' }
    })
    try {
      beacon.start()
      await jest.advanceTimersByTimeAsync(1999)
      expect(execute.mock.calls.length).toBeGreaterThan(10)
      expect(cleanup).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)
      expect(count(held)).toBe(1)
      expect(count(other)).toBe(1)
      const [, vault, retries, signal] = cleanup.mock.calls[0]
      expect(vault).toEqual(atomic)
      expect(retries).toBe(execute.mock.calls[0][2]?.retries)
      expect(cleanup.mock.calls[1][2]).toBe(retries)
      const fills = execute.mock.calls.length
      await jest.advanceTimersByTimeAsync(300)
      expect(execute.mock.calls.length).toBeGreaterThan(fills)
      expect(count(held)).toBe(1)
      expect(count(other)).toBe(4)
      expect(signal?.aborted).toBe(false)
      beacon.stop()
      expect(signal?.aborted).toBe(true)
      beacon.start()
      await jest.advanceTimersByTimeAsync(2100)
      expect(count(held)).toBe(1)
      expect(count(other)).toBe(6)
      pending.resolve()
      await jest.advanceTimersByTimeAsync(1900)
      expect(count(held)).toBe(2)
      expect(cleanup.mock.calls.every(call => call[2] === retries)).toBe(true)
      expect(execute.mock.calls.every(([, , options]) => options?.refundOrders === false)).toBe(true)
      beacon.stop()
      const total = cleanup.mock.calls.length
      await jest.advanceTimersByTimeAsync(4000)
      expect(cleanup).toHaveBeenCalledTimes(total)
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      beacon.stop()
      pending.resolve()
      cleanup.mockReset()
      execute.mockReset()
      jest.useRealTimers()
    }
  })

  it('scans only disjoint refunds during a stalled keeper turn and stops the scan with the keeper', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    jest.useFakeTimers()
    let release!: () => void
    const execute = jest.mocked(executeBeaconStep)
    const refund = jest.mocked(refundNextBeaconOrder)
    execute.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve })
      return { action: 'waiting' }
    })
    refund.mockResolvedValue({ action: 'waiting' })
    try {
      beacon.start()
      await jest.advanceTimersByTimeAsync(1999)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(refund).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)
      expect(refund).toHaveBeenCalledTimes(1)
      expect(refund.mock.calls[0][2]).toBe(execute.mock.calls[0][2]?.retries)
      expect(await beacon.tick()).toBe(false)
      await jest.advanceTimersByTimeAsync(2000)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(refund).toHaveBeenCalledTimes(2)
      const signal = refund.mock.calls[0][3]
      beacon.stop()
      expect(signal?.aborted).toBe(true)
      await jest.advanceTimersByTimeAsync(5000)
      expect(refund).toHaveBeenCalledTimes(2)
      beacon.start()
      await jest.advanceTimersByTimeAsync(2000)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(refund).toHaveBeenCalledTimes(3)
      expect((await beacon.state(true)).admissionPause).toBe('keeper-delayed')
      beacon.stop()
      release()
      await jest.advanceTimersByTimeAsync(0)
      expect(jest.getTimerCount()).toBe(0)
    } finally { beacon.stop(); jest.useRealTimers() }
  })

  it('moves on promptly after one failed order while keeping its retry timer separate', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    jest.useFakeTimers()
    const execute = jest.mocked(executeBeaconStep)
    jest.spyOn(console, 'error').mockImplementation(() => {})
    execute.mockImplementationOnce(async (_client, _descriptor, options) => {
      options!.retries!.failedRefund(receipt.orderTxid)
      throw new Error('one failed refund')
    }).mockResolvedValueOnce({ action: 'waiting' })
    try {
      beacon.start()
      await jest.advanceTimersByTimeAsync(249)
      expect(execute).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(1)
      expect(execute).toHaveBeenCalledTimes(2)
      const queue = execute.mock.calls[1][2]?.retries
      expect(queue?.ready('refund', receipt.orderTxid)).toBe(false)
      expect(queue?.ready('refund', receipt.txid)).toBe(true)
    } finally { beacon.stop(); jest.useRealTimers() }
  })

  it('wakes for the funded draw and backs off after a signer failure', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    jest.useFakeTimers()
    const execute = jest.mocked(executeBeaconStep)
    const error = jest.spyOn(console, 'error').mockImplementation(() => {})
    execute.mockImplementationOnce(async () => ({ action: 'waiting', drawAtMs: Date.now() + 320 }))
      .mockRejectedValueOnce(new Error('Signer refused settlement'))
      .mockResolvedValue({ action: 'waiting' })
    try {
      beacon.start()
      await jest.advanceTimersByTimeAsync(0)
      expect(execute).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(319)
      expect(execute).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(1)
      expect(execute).toHaveBeenCalledTimes(2)
      expect(error).toHaveBeenCalledWith('[beacon]', 'Signer refused settlement')
      await jest.advanceTimersByTimeAsync(2999)
      expect(execute).toHaveBeenCalledTimes(2)
      await jest.advanceTimersByTimeAsync(1)
      expect(execute).toHaveBeenCalledTimes(3)
      await jest.advanceTimersByTimeAsync(999)
      expect(execute).toHaveBeenCalledTimes(3)
      await jest.advanceTimersByTimeAsync(1)
      expect(execute).toHaveBeenCalledTimes(4)
    } finally {
      beacon.stop()
      jest.useRealTimers()
      execute.mockReset()
    }
  })

  it('reports the matched pending ticket without recording a payout or leaking the funding transaction', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const { orderTxid, code, stakeSats, slot, round } = receipt
    const admission = { orderTxid, code, stakeSats, slot, round }
    jest.mocked(recoverBeaconReceipt).mockImplementationOnce(async (_client, _d, _id, report) => {
      report?.({ phase: 'admitted', round, headTxid: snapshot.outpoint.txid, admission })
      return undefined
    })
    await request(publicApi).get('/api/beacon/receipts/' + orderTxid).expect(200, { status: 'pending', admission })
    const timeline = { headTxid: snapshot.outpoint.txid, orderedAt: 1797074742, admittedAt: 1797074746 }
    jest.mocked(recoverBeaconReceipt).mockImplementationOnce(async (_client, _d, _id, report, observe) => {
      observe?.({
        ...admission, ...timeline, admissionTxid: 'cc'.repeat(32), settlementTxid: null, settledAt: null,
        drawAt: 1797074751, orderToAdmissionSec: 4, admissionToDrawSec: 5, drawToSettlementSec: null, orderToSettlementSec: null,
      })
      report?.({ phase: 'admitted', round, headTxid: snapshot.outpoint.txid, admission })
      return undefined
    })
    await request(publicApi).get('/api/beacon/receipts/' + orderTxid).expect(200, { status: 'pending', admission, timeline })
    expect(await receipts.recent()).toEqual([])
    jest.mocked(recoverBeaconReceipt).mockResolvedValueOnce(receipt)
    await request(publicApi).get('/api/beacon/receipts/' + orderTxid).expect(200, { status: 'settled', receipt })
  })

  it('only publishes the keeper-verified proof for the matching funded head and pending timeline', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const round = 34752452
    const signature = '85e83d64a1bfb4f8bf12723554487d114b59d033c223224fdce3bef878e67d50938c996fd2f466cdef9a9bad34a4aa5a'
    const proof = { version: 1 as const, chainHash: QUICKNET.chainHash, round, signature }
    const funded = { ...snapshot, phase: 'funded', batch: { round, ticketsHex: receipt.ticketHex } }
    const head = { ...funded.outpoint, round }
    adapter.read.mockResolvedValue(funded)
    const state = () => request(publicApi).get('/api/beacon').expect(200)
    const { orderTxid, code, stakeSats, slot } = receipt
    const pending = (headTxid = head.txid, admittedRound = round, publishedProof?: typeof proof) => {
      const admission = { orderTxid, code, stakeSats, slot, round: admittedRound }
      const drawAt = timeOfRound(admittedRound)
      const timeline = { headTxid, orderedAt: drawAt - 9, admittedAt: drawAt - 5 }
      jest.mocked(recoverBeaconReceipt).mockImplementationOnce(async (_client, _d, _id, report, observe) => {
        observe?.({
          ...admission, ...timeline, admissionTxid: headTxid, settlementTxid: null, settledAt: null,
          drawAt, orderToAdmissionSec: 4, admissionToDrawSec: 5, drawToSettlementSec: null, orderToSettlementSec: null,
        })
        report?.({ phase: 'admitted', round: admittedRound, headTxid, admission })
        return undefined
      })
      return request(publicApi).get('/api/beacon/receipts/' + orderTxid).expect(200, {
        status: 'pending', admission, timeline: publishedProof ? { ...timeline, drawProof: publishedProof } : timeline,
      })
    }

    await receipts.proofStore.save({ ...proof, signature: '00'.repeat(48) })
    await state().expect(({ body }) => { expect(body).not.toHaveProperty('drawProof') })
    await pending()

    const rejection = new Error('Temporary private operator error')
    jest.mocked(executeBeaconStep).mockImplementationOnce(async (_client, _descriptor, options) => {
      options?.onDrawProof?.({ ...head, vout: 1, signature })
      await state().expect(({ body }) => { expect(body).not.toHaveProperty('drawProof') })
      options?.onDrawProof?.({ ...head, signature })
      await state().expect(({ body }) => {
        expect(body.drawProof).toEqual(proof)
        expect(body.recent).toEqual([])
      })
      await pending(head.txid, round, proof)
      options?.onSettlement?.({ ...head, outcome: 'submission-failed' })
      throw rejection
    })
    await expect(beacon.tick()).rejects.toBe(rejection)
    await state().expect(({ body, text }) => {
      expect(body.drawProof).toEqual(proof)
      expect(body.recent).toEqual([])
      expect(text).not.toContain(rejection.message)
    })
    await pending('bc'.repeat(32))
    await pending(head.txid, round + 1)

    for (const other of [
      { ...funded, outpoint: { ...funded.outpoint, txid: 'bc'.repeat(32) } },
      { ...funded, outpoint: { ...funded.outpoint, vout: 1 } },
      { ...funded, batch: { ...funded.batch, round: round + 1 } },
      snapshot,
    ]) {
      adapter.read.mockResolvedValue(other)
      await beacon.state(true)
      await state().expect(({ body }) => { expect(body).not.toHaveProperty('drawProof') })
    }
    expect(await receipts.recent()).toEqual([])
  })

  it('reconstructs an indexed receipt missing from the database and persists it', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    jest.mocked(recoverBeaconReceipt).mockResolvedValueOnce(receipt).mockResolvedValueOnce('refunded')
    await request(app).get('/api/beacon/receipts/invalid').expect(400)
    await request(app).get(`/api/beacon/receipts/${receipt.orderTxid}`).expect(200, { status: 'settled', receipt })
    expect(await receipts.receipt(receipt.orderTxid)).toEqual(receipt)
    await request(app).get(`/api/beacon/receipts/${'bb'.repeat(32)}`).expect(200, { status: 'refunded' })
    expect(recoverBeaconReceipt).toHaveBeenCalledTimes(2)
  })

  it('lets the game executor run while the independent renewal watches are registering', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    let confirmed!: (registrations: Awaited<ReturnType<typeof registerBeaconRenewals>>) => void
    jest.mocked(registerBeaconRenewals).mockImplementationOnce(() => new Promise(resolve => { confirmed = resolve }))
    jest.mocked(executeBeaconStep).mockResolvedValue({ action: 'waiting' })
    const config = { publicUrl: 'https://executor.invalid', adminUrl: 'http://127.0.0.1:7088' }
    beacon = new BeaconService({} as Wallet, pool, adapter, receipts, maintain, config)
    expect(await beacon.tick()).toBe(false)
    expect(await beacon.tick()).toBe(false)
    expect(executeBeaconStep).toHaveBeenCalledTimes(2)
    expect(maintain).toHaveBeenCalledWith(expect.any(Function))
    expect(registerBeaconRenewals).toHaveBeenCalledTimes(1)
    expect(registerBeaconRenewals).toHaveBeenCalledWith(expect.anything(), descriptor, config)
    const active = { id: '1', address: 'regtest', templateId: 'aa'.repeat(32) }
    confirmed({ funded: active, idle: active, orders: active, members: active })
  })

  it('reports keeper-only renewal on the current funded head when no Executor is configured', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    adapter.read.mockResolvedValue({ ...snapshot, phase: 'funded', batch: { round: 34757129, ticketsHex: receipt.ticketHex } })
    const { body } = await request(publicApi).get('/api/beacon').expect(200)
    expect(body.renewalWatch).toEqual({ version: 1, ...snapshot.outpoint, phase: 'funded', status: 'keeper-only' })
    expect(body).not.toHaveProperty('executor')
  })

  it('reports the watch result publicly and keeps registration details on the admin API', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    serve({ publicUrl: 'https://executor.invalid', adminUrl: 'http://127.0.0.1:7088' })
    const adminStatus = async () => (await request(app).get('/api/admin/beacon').expect(200)).body.executor
    expect(await adminStatus()).toEqual({
      status: 'waiting', watchCount: 0, lastRegisteredAt: null, nextAttemptAt: null,
    })
    await request(publicApi).get('/api/admin/beacon').expect(404)
    expect(await beacon.tick()).toBe(false)
    expect(registerBeaconRenewals).not.toHaveBeenCalled()

    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const active = { id: '1', address: 'regtest', templateId: 'aa'.repeat(32) }
    const registrations = {
      funded: active,
      idle: { ...active, id: '2' },
      orders: { ...active, id: '3' },
      members: { ...active, id: '4' },
    }
    let confirm!: (value: typeof registrations) => void
    jest.mocked(registerBeaconRenewals)
      .mockImplementationOnce(() => new Promise(resolve => { confirm = resolve }))
      .mockRejectedValueOnce(new Error('Executor offline'))
      .mockResolvedValueOnce(registrations)
    jest.mocked(executeBeaconStep).mockResolvedValue({ action: 'waiting' })

    await beacon.tick()
    expect(await adminStatus()).toMatchObject({
      status: 'registering', watchCount: 0, lastRegisteredAt: null,
    })
    confirm(registrations)
    const registeredAt = Date.now()
    const registered = await adminStatus()
    expect(registered).toMatchObject({ status: 'registered', watchCount: 4, lastRegisteredAt: registeredAt })
    expect(registered.nextAttemptAt).toBeGreaterThan(registeredAt)
    const view = (await request(publicApi).get('/api/beacon').expect(200)).body
    const scope = { version: 1, ...snapshot.outpoint, phase: 'idle' }
    expect(view).not.toHaveProperty('executor')
    expect(view.renewalWatch).toEqual({ ...scope, status: 'registered', checkedAt: registeredAt })
    expect(JSON.stringify(view)).not.toContain('executor.invalid')
    expect(JSON.stringify(view)).not.toContain(active.templateId)

    now.mockReturnValue(registered.nextAttemptAt)
    expect((await beacon.state(true)).renewalWatch).toEqual({ ...scope, status: 'stale', checkedAt: registeredAt })
    await beacon.tick()
    const retry = await adminStatus()
    expect(retry).toMatchObject({ status: 'retrying', watchCount: 0, lastRegisteredAt: registeredAt })
    expect(retry.nextAttemptAt).toBeGreaterThan(Date.now())
    expect((await beacon.state(true)).renewalWatch).toEqual({ ...scope, status: 'retrying', checkedAt: registeredAt })
    await beacon.tick()
    expect(registerBeaconRenewals).toHaveBeenCalledTimes(2)
    now.mockReturnValue(retry.nextAttemptAt)
    await beacon.tick()
    expect(await adminStatus()).toMatchObject({ status: 'registered', watchCount: 4, lastRegisteredAt: Date.now() })
    expect((await beacon.state(true)).renewalWatch).toEqual({ ...scope, status: 'registered', checkedAt: Date.now() })
  })

  it('keeps due renewal checks alive while the same settlement and a refund are both unresolved', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    jest.useFakeTimers()
    const settlement = deferred<void>(), refund = deferred<void>(), renewal = deferred<void>()
    const step = jest.mocked(executeBeaconStep)
    step.mockImplementationOnce(async () => { await settlement.pending; return { action: 'waiting' } })
    jest.mocked(refundNextBeaconOrder).mockImplementationOnce(async () => {
      await refund.pending
      return { action: 'waiting' }
    })
    const due = Date.now() + 5000
    const work = jest.fn(() => renewal.pending)
    maintain.mockImplementation(async () => { if (Date.now() >= due) await work() })
    try {
      beacon.start()
      await jest.advanceTimersByTimeAsync(4500)
      expect(work).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(20_000)
      expect(work).toHaveBeenCalledTimes(1)
      expect(step).toHaveBeenCalledTimes(1)
      expect(refundNextBeaconOrder).toHaveBeenCalledTimes(1)
      beacon.stop()
      renewal.resolve()
      refund.resolve()
      await jest.advanceTimersByTimeAsync(8000)
      expect(work).toHaveBeenCalledTimes(1)
    } finally {
      beacon.stop()
      renewal.resolve()
      refund.resolve()
      settlement.resolve()
      await jest.advanceTimersByTimeAsync(0)
      jest.useRealTimers()
    }
  })

  it.each(['submitted', 'succeeded', 'offline', 'registering'])(
    'bounds Executor priority for a still-current head when the watch is %s across a restart', async mode => {
      await pool.beginBootstrap(setup)
      await pool.finishBootstrap(descriptor)
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
      const fallbackAt = Date.now() + 10_000
      const head = { ...snapshot, phase: 'funded' as const, batch: { round: 45, ticketsHex: receipt.ticketHex },
        recoveryMarginSeconds: 2400, expiresAt: fallbackAt + 6_600_000, expiresAtHeight: null }
      const decisions: boolean[] = []
      maintain.mockImplementation(async canStart => { decisions.push(await canStart!(head)) })
      const active = { id: '1', address: 'regtest', templateId: 'aa'.repeat(32) }
      const watches = { idle: active, funded: active, orders: active, members: active }
      const stalled = deferred<typeof watches>()
      jest.mocked(registerBeaconRenewals).mockImplementation(async () => mode === 'registering' ? stalled.pending : watches)
      jest.mocked(executeBeaconStep).mockResolvedValue({ action: 'waiting' })
      let offline = false
      const config = {
        publicUrl: 'https://executor.invalid', adminUrl: 'http://127.0.0.1:7088',
        fetch: async () => {
          if (offline) throw new Error('offline')
          const status = mode === 'offline' ? 'submitted' : mode
          return Response.json({ attempts: [{ status, coins: [head.outpoint.txid + ':0'] }] })
        },
      }
      try {
        serve(config)
        await beacon.tick()
        await new Promise<void>(resolve => setImmediate(resolve))
        now.mockReturnValue(fallbackAt)
        await beacon.tick()
        offline = mode === 'offline'
        now.mockReturnValue(fallbackAt + 595_000)
        await beacon.tick()
        now.mockReturnValue(fallbackAt + 600_000)
        await beacon.tick()
        expect(decisions).toEqual([false, false, false, true])
        beacon.stop()
        serve(config)
        await beacon.tick()
        expect(decisions.at(-1)).toBe(true)
      } finally { stalled.resolve(watches) }
    })

  it('waits during Executor priority and lets an explicit failed attempt hand over early', async () => {
    await pool.beginBootstrap(setup)
    await pool.finishBootstrap(descriptor)
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    const head = { ...snapshot, recoveryMarginSeconds: 2400, expiresAt: Date.now() + 6_615_000 }
    const decisions: boolean[] = []
    maintain.mockImplementation(async canStart => { decisions.push(await canStart!(head)) })
    const configFetch = jest.fn(async () => Response.json({
      attempts: [{ status: 'submitted', coins: [`${head.outpoint.txid}:${head.outpoint.vout}`] }],
    }))
    const active = { id: '1', address: 'regtest', templateId: 'aa'.repeat(32) }
    jest.mocked(registerBeaconRenewals).mockResolvedValueOnce({ funded: active, idle: active, orders: active, members: active })
    jest.mocked(executeBeaconStep).mockResolvedValue({ action: 'waiting' })
    beacon = new BeaconService({} as Wallet, pool, adapter, receipts, maintain, {
      publicUrl: 'https://executor.invalid', adminUrl: 'http://127.0.0.1:7088', fetch: configFetch,
    })
    await beacon.tick()
    expect(decisions).toEqual([false])
    expect(configFetch).not.toHaveBeenCalled()
    await new Promise<void>(resolve => setImmediate(resolve))
    now.mockReturnValue(Date.now() + 20_000)
    await beacon.tick()
    expect(decisions).toEqual([false, false])
    expect(configFetch).toHaveBeenCalledTimes(2)
    configFetch.mockRejectedValueOnce(new Error('Executor offline')).mockRejectedValueOnce(new Error('Executor offline'))
    now.mockReturnValue(Date.now() + 5000)
    await beacon.tick()
    expect(decisions).toEqual([false, false, false])
    configFetch.mockImplementation(async () => Response.json({ attempts: [{ status: 'failed', coins: [`${head.outpoint.txid}:0`] }] }))
    now.mockReturnValue(Date.now() + 5000)
    await beacon.tick()
    expect(decisions).toEqual([false, false, false, true])
  })
})

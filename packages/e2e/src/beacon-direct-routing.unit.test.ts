import express from 'express'
import request from 'supertest'
import { createBeaconAdminRoutes, createBeaconRoutes, type BeaconPublicState, type BeaconReceiptState } from 'arkade-coinflip-server'
import type { PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip'
import { pairedDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'

const genesis = 'aa'.repeat(32)
const [primary, secondary] = pairedDescriptors({
  controlAssetId: genesis + '0000',
  shareAssetId: genesis + '0100',
  beacon: { games: 2, pairedDirect: 1, directAdmission: 1, atomicLiquidity: 1, admissionProof: 1, drand: 'evmnet' },
  bootstrapTxid: 'bb'.repeat(32),
  maxStakeBps: 2000, minHouseEdgeBps: 100,
} as PoolGameDescriptor)

const orderTxid = '11'.repeat(32)

function service(descriptor: PoolGameDescriptor, navSats = '50000') {
  const view: BeaconPublicState = {
    descriptor, status: 'ready', recent: [],
    snapshot: { navSats, phase: 'idle', readyForOperations: true, outpoint: {
      txid: descriptor.bootstrapTxid, vout: descriptor === primary ? 0 : 2,
    } } as PoolGameSnapshot,
  }
  return {
    view,
    descriptor: jest.fn(async () => descriptor),
    state: jest.fn(async () => view),
    directAdmission: jest.fn(async (_body: unknown, sent: () => void) => { sent(); return orderTxid }),
    canRouteDirect: jest.fn(async () => true),
    receipt: jest.fn<Promise<BeaconReceiptState>, [string]>(async () => ({ status: 'pending' })),
    retirement: jest.fn(async () => undefined),
    activity: jest.fn(),
    executorStatus: jest.fn(() => ({ status: 'registered', watchCount: 2, lastRegisteredAt: null, nextAttemptAt: null })),
    proofRecovery: jest.fn(), settlementAttempts: jest.fn(),
    resumeAdmissions: jest.fn(async (_outpoint: string) => true),
  }
}

it('only suggests earlier draws after recent fast admissions, clearing on slow or ambiguous submission', async () => {
  const main = service(primary), peer = service(secondary)
  const app = express().use(createBeaconRoutes(main, peer))
  let clock = 0
  const time = jest.spyOn(performance, 'now').mockImplementation(() => clock)
  const hint = async () => (await request(app).post('/api/beacon/route').send({ stakeSats: 500, code: 0 })
    .expect(200)).body.shortDraw
  const play = (status = 200) => request(app).post('/api/beacon/direct')
    .send({ controlAssetId: primary.controlAssetId }).expect(status)
  try {
    await play()
    await play()
    expect(await hint()).toBeUndefined()
    await play()
    expect(await hint()).toBe(true)
    clock += 300001
    expect(await hint()).toBeUndefined()
    for (let i = 0; i < 3; i++) await play()
    expect(await hint()).toBe(true)
    main.directAdmission.mockImplementationOnce(async (_body, sent) => { sent(); clock += 1501; return orderTxid })
    await play()
    expect(await hint()).toBeUndefined()
    for (let i = 0; i < 3; i++) await play()
    expect(await hint()).toBe(true)
    main.directAdmission.mockImplementationOnce(async (_body, sent) => { sent(); throw new Error('No response') })
    await play(202)
    expect(await hint()).toBeUndefined()
  } finally { time.mockRestore() }
})

it('routes simultaneous requests to distinct eligible vaults and exposes both heads', async () => {
  const main = service(primary, '40000'), peer = service(secondary)
  const app = express().use(createBeaconRoutes(main, peer))
  const route = () => request(app).post('/api/beacon/route').send({ stakeSats: 500, code: 0 }).expect(200)
    .expect('Cache-Control', 'no-store')
  const results = await Promise.all([route(), route()])
  expect(new Set(results.map(r => r.body.controlAssetId))).toEqual(new Set([primary.controlAssetId, secondary.controlAssetId]))
  const state = await request(app).get('/api/beacon').expect(200)
  expect(state.body).toEqual({ ...main.view, peer: peer.view })

  await request(app).post('/api/beacon/route').send({ stakeSats: 9_000, code: 0 })
    .expect(200, { controlAssetId: secondary.controlAssetId })
  await request(app).post('/api/beacon/route').send({ stakeSats: 500, code: 192 }).expect(400)

  main.view.status = 'delayed'
  await route().expect(200, { controlAssetId: secondary.controlAssetId })
  peer.canRouteDirect.mockResolvedValue(false)
  await request(app).post('/api/beacon/route').send({ stakeSats: 500, code: 0 }).expect(409)
})

it('keeps the healthy vault available when its peer state read fails', async () => {
  const main = service(primary), peer = service(secondary)
  main.state.mockRejectedValue(new Error('Indexer unavailable for primary'))
  const app = express().use(createBeaconRoutes(main, peer))
  const state = await request(app).get('/api/beacon').expect(200)
  expect(state.body.status).toBe('unavailable')
  expect(state.body.descriptor.controlAssetId).toBe(primary.controlAssetId)
  expect(state.body.peer.status).toBe('ready')
  await request(app).post('/api/beacon/route').send({ stakeSats: 500, code: 0 })
    .expect(200, { controlAssetId: secondary.controlAssetId })
})

it('reports disjoint server-side durations for a successful direct admission', async () => {
  const main = service(primary), peer = service(secondary)
  const app = express().use(createBeaconRoutes(main, {
    ...peer,
    directAdmission: async (_body, sent, finished) => {
      finished?.('prepare')
      finished?.('inputs')
      finished?.('verify')
      sent()
      finished?.('sign')
      finished?.('arkd')
      return orderTxid
    },
  }))
  const result = await request(app).post('/api/beacon/direct').send({ controlAssetId: secondary.controlAssetId }).expect(200)
  expect(result.headers['server-timing'].split(', ').map((field: string) => field.replace(/;dur=\d+\.\d$/, '')))
    .toEqual(['prepare', 'inputs', 'verify', 'sign', 'arkd'])
})

it('sends a signed request only to its selected vault and preserves uncertain submit semantics', async () => {
  const main = service(primary), peer = service(secondary)
  const app = express().use(createBeaconRoutes(main, peer))
  const spend = (controlAssetId: string) => request(app).post('/api/beacon/direct').send({ controlAssetId })
  await spend(secondary.controlAssetId).expect(200, { status: 'accepted', txid: orderTxid })
  expect(main.directAdmission).not.toHaveBeenCalled()
  expect(peer.directAdmission).toHaveBeenCalledTimes(1)
  await spend(genesis + '0400').expect(409, { status: 'not-submitted' })
  expect(peer.directAdmission).toHaveBeenCalledTimes(1)

  peer.directAdmission.mockImplementationOnce(async (_body, sent) => {
    sent()
    throw new Error('Transport failed after submission')
  })
  await spend(secondary.controlAssetId).expect(202, { status: 'checking' })
  expect(main.directAdmission).not.toHaveBeenCalled()
})

it('returns a peer receipt with the correct vault without waiting for the primary lookup', async () => {
  const main = service(primary), peer = service(secondary)
  main.receipt.mockImplementation(() => new Promise(() => {}))
  const receipt = { orderTxid } as Extract<BeaconReceiptState, { status: 'settled' }>['receipt']
  peer.receipt.mockResolvedValue({ status: 'settled', receipt })
  const app = express().use(createBeaconRoutes(main, peer))
  await request(app).get('/api/beacon/receipts/' + orderTxid).expect(200, { status: 'settled', receipt, receiptVault: secondary })
})

it('restricts paired setup to an enabled dashboard and can resume the selected vault', async () => {
  const main = service(primary), peer = service(secondary)
  const pool = { bootstrap: jest.fn(), bootstrapStatus: jest.fn(async () => 'unconfigured' as const) }
  const app = express().use(express.json()).use(createBeaconAdminRoutes(pool, main, undefined, true, peer))
  const setup = '/api/admin/beacon/bootstrap'
  await request(app).post(setup).send({ beacon: { directAdmission: 1 } }).expect(409)
  expect(pool.bootstrap).not.toHaveBeenCalled()
  await request(app).post(setup).send({ beacon: { directAdmission: 1, pairedDirect: 1 } }).expect(200)
  expect(pool.bootstrap).toHaveBeenCalledTimes(1)
  const state = await request(app).get('/api/admin/beacon').expect(200)
  expect(state.body.peer).toEqual({ ...peer.view, executor: peer.executorStatus() })
  await request(app).post('/api/admin/beacon/resume').send({
    controlAssetId: secondary.controlAssetId, quicknetCheck: orderTxid + ':0',
  }).expect(200, { resumed: true })
  expect(main.resumeAdmissions).not.toHaveBeenCalled()
  expect(peer.resumeAdmissions).toHaveBeenCalledWith(orderTxid + ':0')

  const unpaired = express().use(express.json()).use(createBeaconAdminRoutes(pool, main, undefined, true))
  await request(unpaired).post(setup).send({ beacon: { directAdmission: 1, pairedDirect: 1 } }).expect(409)
  expect(pool.bootstrap).toHaveBeenCalledTimes(1)
})

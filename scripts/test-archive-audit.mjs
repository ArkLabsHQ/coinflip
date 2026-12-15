import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { inspectLiveWager, originalWager, readArchivedPrimary } from './inspect-live-wager.mjs'
import { reconcileElasticPool } from './audit-elastic.mjs'
import { ledgerForVault, mutinynet as policy, mutinynetBeaconPath, poolVaults } from './mutinynet-pools.mjs'

const descriptor = {
  version: 1, network: 'mutinynet', operatorUrl: policy.operator, bootstrapTxid: policy.historical[0],
  beacon: { games: 2 }, checkpointPsbts: ['first', 'second'],
}

test('requires a descriptor for the pinned primary and both activation checkpoints', () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-archive-'))
  const file = join(directory, 'archive.json')
  const save = value => writeFileSync(file, JSON.stringify(value))
  try {
    save(descriptor)
    assert.deepEqual(readArchivedPrimary(file), descriptor)
    for (const invalid of [
      { descriptor }, { ...descriptor, network: 'regtest' },
      { ...descriptor, operatorUrl: policy.operator + '/other' }, { ...descriptor, bootstrapTxid: '00'.repeat(32) },
    ]) {
      save(invalid)
      assert.throws(() => readArchivedPrimary(file), /pinned MutinyNet primary/)
    }
    save({ ...descriptor, checkpointPsbts: ['first'] })
    assert.throws(() => readArchivedPrimary(file), /both bootstrap checkpoints/)
  } finally { unlinkSync(file); rmdirSync(directory) }
})

test('rejects another archive order and mode before reading any network state', async () => {
  await assert.rejects(inspectLiveWager('ab'.repeat(32), { archivedPrimary: descriptor }), /original MutinyNet order/)
  await assert.rejects(inspectLiveWager(originalWager, { archivedPrimary: { ...descriptor, network: 'regtest' } }),
    /pinned MutinyNet primary/)
  const audit = fileURLToPath(new URL('./audit-pools.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [audit, '--regtest', '--archive', 'unused.json'], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--archive requires the MutinyNet audit/)
})

test('reads the selected lane and requires the exact pinned activation', async t => {
  const { primary, north } = policy.activations
  const path = '/api/beacon'
  const reads = t.mock.method(globalThis, 'fetch', async () => Response.json({
    descriptor: { ...descriptor, bootstrapTxid: primary },
  }))
  await assert.rejects(inspectLiveWager(undefined, { lane: 'north' }), /pinned MutinyNet north/)
  assert.equal(new URL(reads.mock.calls[0].arguments[0]).pathname, '/lanes/north' + path)

  reads.mock.mockImplementation(async () => Response.json({ descriptor: { ...descriptor, bootstrapTxid: north } }))
  await assert.rejects(inspectLiveWager(undefined), /pinned MutinyNet primary/)
  assert.equal(new URL(reads.mock.calls[1].arguments[0]).pathname, '/lanes/primary' + path)
  assert.equal(await inspectLiveWager(undefined, { lane: 'north' }), undefined)
  await assert.rejects(inspectLiveWager(undefined, { lane: policy.defaultPool }), new RegExp('pinned MutinyNet ' + policy.defaultPool))
  assert.equal(new URL(reads.mock.calls[3].arguments[0]).pathname, path)
  reads.mock.mockImplementation(async () => Response.json({ descriptor: { ...descriptor, bootstrapTxid: policy.activations.direct } }))
  assert.equal(await inspectLiveWager(undefined, { lane: 'direct' }), undefined)
  assert.equal(new URL(reads.mock.calls[4].arguments[0]).pathname, mutinynetBeaconPath('direct'))

  await assert.rejects(inspectLiveWager(undefined, { lane: 'constructor' }), /pinned MutinyNet lane/)
  await assert.rejects(inspectLiveWager(originalWager, { lane: 'north', archivedPrimary: descriptor }), /primary lane/)
  assert.equal(reads.mock.callCount(), 5)
})

test('uses the funded Direct admission ID as the wager ID', async t => {
  const txid = 'aa'.repeat(32)
  const path = mutinynetBeaconPath('direct')
  const round = 23800000
  const state = {
    descriptor: { ...descriptor, bootstrapTxid: policy.activations.direct, beacon: { games: 2, directAdmission: 1 } },
    snapshot: { phase: 'funded', outpoint: { txid, vout: 0 }, batch: { round } },
  }
  const urls = []
  t.mock.method(globalThis, 'fetch', async url => {
    const observed = new URL(url).pathname
    urls.push(observed)
    if (observed === path) return Response.json(state)
    assert.equal(observed, path + '/activity')
    return Response.json({ head: txid, events: [{ kind: 'admission', txid, round }] })
  })
  const checkpoints = t.mock.method(RestIndexerProvider.prototype, 'getVirtualTxs', async () => {
    throw new Error('An atomic admission has no separately funded order to discover')
  })
  const end = new Error('End before operator reads')
  t.mock.method(RestOperatorProvider.prototype, 'getInfo', async () => { throw end })
  await assert.rejects(inspectLiveWager(undefined, { lane: 'direct' }), end)
  assert.equal(checkpoints.mock.callCount(), 0)
  assert.deepEqual(urls, [path, path + '/activity'])
})

function pair(activation) {
  const genesis = 'de'.repeat(32)
  const common = { ...descriptor, bootstrapTxid: activation, shareAssetId: genesis + '0100',
    beacon: { games: 2, pairedDirect: 1, directAdmission: 1 } }
  const snapshot = { supply: '100000', phase: 'funded', batch: { round: 23800000 } }
  return {
    descriptor: { ...common, controlAssetId: genesis + '0000' },
    snapshot: { ...snapshot, navSats: '4500', outpoint: { txid: 'ab'.repeat(32), vout: 0 } },
    peer: {
      descriptor: { ...common, controlAssetId: genesis + '0200' },
      snapshot: { ...snapshot, navSats: '5700', outpoint: { txid: 'cd'.repeat(32), vout: 0 } },
    },
  }
}

test('requires both pinned vaults and reconciles the shared report in either head order', () => {
  const state = pair('ef'.repeat(32))
  const views = poolVaults(state)
  assert.deepEqual(views, [state, state.peer])
  const head = state.snapshot.outpoint.txid, siblingHead = state.peer.snapshot.outpoint.txid
  const report = { head, siblingHead, supply: '100000', equitySats: '10200', events: [] }
  assert.equal(ledgerForVault(report, views), report)
  assert.deepEqual(ledgerForVault(report, views, 1), { ...report, head: siblingHead, siblingHead: head })
  for (const change of [{ siblingHead: head }, { equitySats: '10201' }, { supply: '200000' }]) {
    assert.throws(() => ledgerForVault({ ...report, ...change }, views))
  }
  for (const change of [{ controlAssetId: state.descriptor.controlAssetId }, { bootstrapTxid: 'dd'.repeat(32) },
    { shareAssetId: 'aa'.repeat(32) + '0100' }]) {
    assert.throws(() => poolVaults({ ...state, peer: { ...state.peer, descriptor: { ...state.peer.descriptor, ...change } } }),
      /Peer descriptor differs/)
  }
})

test('uses the shared activity endpoint to select an admission from either funded vault', async t => {
  const activation = policy.activations.paired ?? 'ee'.repeat(32)
  if (!policy.activations.paired) {
    policy.activations.paired = activation
    t.after(() => { delete policy.activations.paired })
  }
  const state = pair(activation)
  const path = mutinynetBeaconPath('paired')
  const head = state.snapshot.outpoint.txid, siblingHead = state.peer.snapshot.outpoint.txid
  const [first, second] = [state, state.peer].map(({ snapshot }) => ({
    kind: 'admission', txid: snapshot.outpoint.txid, round: snapshot.batch.round,
  }))
  const report = { head, siblingHead, supply: '100000', equitySats: '10200', events: [second, first] }
  const reads = t.mock.method(globalThis, 'fetch', async url => {
    const observed = new URL(url).pathname
    if (observed === path) return Response.json(state)
    assert.equal(observed, path + '/activity')
    return Response.json(report)
  })
  const stop = new Error('Abort before index reads')
  const info = t.mock.method(RestOperatorProvider.prototype, 'getInfo', async () => { throw stop })
  await assert.rejects(inspectLiveWager(undefined, { lane: 'paired' }), stop)
  assert.equal(info.mock.callCount(), 1)
  assert.deepEqual(reads.mock.calls.map(call => new URL(call.arguments[0]).pathname), [path, path + '/activity'])
  report.siblingHead = 'fa'.repeat(32)
  await assert.rejects(inspectLiveWager(undefined, { lane: 'paired' }), /Pool peer head changed/)
  assert.equal(info.mock.callCount(), 1, 'No index lookup should follow an inconsistent public read')
})

function elastic() {
  const genesis = 'ea'.repeat(32), activation = policy.activations.elastic
  const now = Date.now()
  const common = { ...descriptor, bootstrapTxid: activation, shareAssetId: genesis + '0100',
    minHouseEdgeBps: 100, maxStakeBps: 2000, operatorFeeBps: 0,
    beacon: { games: 2, pairedDirect: 1, directAdmission: 1, fastSettlement: 1, elasticDirect: 1,
      atomicLiquidity: 1, admissionProof: 1, drand: 'evmnet', depositFeeBps: 50, withdrawalFeeBps: 75 } }
  const slots = [0, 2, 3, 4, 5].map((id, i) => {
    const nav = i === 0 ? 40000 : i === 4 ? 0 : 20000
    const outpoint = { txid: i === 4 ? activation : String(i + 1).repeat(64), vout: i === 0 ? 0 : i === 4 ? 5 : 1 }
    return {
      descriptor: { ...common, controlAssetId: genesis + '0' + id + '00' }, status: 'ready',
      snapshot: { outpoint, phase: 'idle', navSats: String(nav), valueSats: String(nav + 330),
        supply: i ? '120000' : '100000', ...(!i && { activeCount: 3 }), readyForOperations: true,
        admissionClosesAt: now + 6_000_000, expiresAt: now + 14_000_000, expiresAtHeight: null, recoveryMarginSeconds: 2400 },
      renewalWatch: { version: 1, ...outpoint, phase: 'idle', status: 'registered', checkedAt: now },
    }
  })
  const [bank, ...games] = slots
  const scripts = slots.map(({ descriptor }) => descriptor.controlAssetId)
  const report = { head: bank.snapshot.outpoint.txid, gameHeads: games.map(g => g.snapshot.outpoint.txid),
    supply: bank.snapshot.supply, equitySats: '100000', lockedStakeSats: '0', events: [] }
  const indexed = { ...report, ...bank.descriptor, script: scripts[0], blockers: [] }
  return { state: { ...bank, games }, snapshots: structuredClone(slots.map(v => v.snapshot)), scripts, report, indexed, now }
}

test('binds all elastic slots, their order, treasury supply, equity and pinned activation', async t => {
  const { state, report } = elastic()
  const vaults = poolVaults(state)
  assert.equal(vaults.length, 5)
  for (const i of vaults.keys()) assert.equal(ledgerForVault(report, vaults, i), report)
  for (const patch of [{ gameHeads: report.gameHeads.toReversed() }, { gameHeads: [] },
    { supply: '120000' }, { equitySats: '99999' }, { siblingHead: report.gameHeads[0] }]) {
    assert.throws(() => ledgerForVault({ ...report, ...patch }, vaults))
  }
  assert.throws(() => poolVaults({ ...state, games: state.games.slice(1) }))
  assert.throws(() => poolVaults({ ...state, games: state.games.toReversed() }))
  const other = structuredClone(state)
  other.games[2].descriptor.bootstrapTxid = policy.activations.paired
  assert.throws(() => poolVaults(other), /pinned treasury/)
  const path = mutinynetBeaconPath('elastic')
  const reads = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).pathname, path)
    return Response.json({ ...state, descriptor: { ...state.descriptor, bootstrapTxid: policy.activations.paired } })
  })
  await assert.rejects(inspectLiveWager(undefined, { lane: 'elastic' }), /pinned MutinyNet elastic/)
  assert.equal(reads.mock.callCount(), 1)
})

test('reports only single-game limits, binds the parked renewal and rejects inconsistent indexed heads', () => {
  const { state, snapshots, indexed, scripts, now } = elastic()
  const vaults = poolVaults(state)
  const inspect = () => reconcileElasticPool(vaults, indexed, snapshots, scripts, now)
  const result = inspect()
  assert.equal(result.vaults.length, 5)
  assert.equal(result.totalSats, '101650')
  assert.equal(result.activeCount, 3)
  assert.deepEqual(result.blockers, [])
  assert.deepEqual(result.vaults[0].limitsIfIdle, [])
  assert.deepEqual(result.limitsIfIdle, result.vaults[1].limitsIfIdle)
  assert(result.vaults[4].limitsIfIdle.every(item => item.maxStakeSats === 0))
  assert.equal(result.limitsIfIdle.find(limit => limit.code === 0).maxStakeSats, 4000)
  assert(result.limitsIfIdle.find(limit => limit.code === 134).maxStakeSats < 500)
  state.games[3].renewalWatch.checkedAt -= 600_000
  assert.deepEqual(inspect().blockers, ['renewal-unconfirmed'])
  state.games[1].admissionPause = 'keeper-delayed'
  assert(inspect().blockers.includes('keeper-not-ready'))
  assert.throws(() => reconcileElasticPool(vaults, indexed, snapshots, scripts.map(() => scripts[0]), now), /distinct/)
  const stale = structuredClone(snapshots)
  stale[2].outpoint.vout = 0
  assert.throws(() => reconcileElasticPool(vaults, indexed, stale, scripts, now), /moved/)
  assert.throws(() => reconcileElasticPool(vaults, { ...indexed, lockedStakeSats: '500' }, snapshots, scripts, now))
  state.games[2].snapshot.navSats = '25000'
  assert.throws(inspect, /differs from its indexed state/)
})

test('discovers a pending elastic game from the shared ledger even while the bank is idle', async t => {
  const { state, report } = elastic()
  const path = mutinynetBeaconPath('elastic')
  const game = state.games[2].snapshot
  game.phase = 'funded'
  game.outpoint.vout = 0
  game.batch = { round: 23800001 }
  game.valueSats = '20830'
  report.lockedStakeSats = '500'
  report.events.push({ kind: 'admission', txid: game.outpoint.txid, round: game.batch.round })
  const reads = t.mock.method(globalThis, 'fetch', async url => {
    const observed = new URL(url).pathname
    if (observed === path) return Response.json(state)
    assert.equal(observed, path + '/activity')
    return Response.json(report)
  })
  const stop = new Error('Abort before index reads')
  const info = t.mock.method(RestOperatorProvider.prototype, 'getInfo', async () => { throw stop })
  await assert.rejects(inspectLiveWager(undefined, { lane: 'elastic' }), stop)
  assert.deepEqual(reads.mock.calls.map(call => new URL(call.arguments[0]).pathname), [path, path + '/activity'])
  report.gameHeads[2] = 'fa'.repeat(32)
  await assert.rejects(inspectLiveWager(undefined, { lane: 'elastic' }), /Pool game heads changed/)
  assert.equal(info.mock.callCount(), 1)
})

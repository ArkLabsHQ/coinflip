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

test('uses Elastic at the root and never requests an archived pool as live', async t => {
  const { state } = elastic()
  const reads = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).pathname, '/api/beacon')
    return Response.json(state)
  })
  assert.equal(await inspectLiveWager(undefined), undefined)
  for (const lane of ['primary', 'north', 'direct', 'paired', 'constructor']) {
    await assert.rejects(inspectLiveWager(undefined, { lane }), /Only Elastic/)
  }
  await assert.rejects(inspectLiveWager(originalWager, { lane: 'elastic', archivedPrimary: descriptor }), /primary lane/)
  assert.equal(reads.mock.callCount(), 1)
  for (const change of [
    { network: 'regtest' }, { operatorUrl: policy.operator + '/other' }, { bootstrapTxid: policy.activations.paired },
    { beacon: { ...state.descriptor.beacon, elasticDirect: undefined } },
    { beacon: { ...state.descriptor.beacon, drand: undefined } },
  ]) {
    reads.mock.mockImplementation(async () => Response.json({ ...state, descriptor: { ...state.descriptor, ...change } }))
    await assert.rejects(inspectLiveWager(undefined), /pinned MutinyNet elastic/)
  }
})

test('inspects an archived order independently of live pool state', async t => {
  const reads = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected public read') })
  const stop = new Error('Abort before index reads')
  t.mock.method(RestOperatorProvider.prototype, 'getInfo', async () => { throw stop })
  await assert.rejects(inspectLiveWager(originalWager, { archivedPrimary: descriptor }), stop)
  assert.equal(reads.mock.callCount(), 0)
})

test('only audits the live root and rejects a prior activation even when both registries name Elastic', () => {
  const audit = new URL('./audit-pools.mjs', import.meta.url)
  const prior = { ...descriptor, bootstrapTxid: policy.activations.paired, beacon: { pairedDirect: 1, drand: 'evmnet' } }
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
    globalThis.fetch = async url => {
      const { pathname } = new URL(url)
      if (pathname === '/api/lanes') return Response.json({ lanes: ['elastic'],
        proofHistory: { drand: 'evmnet', complete: true, rejectedBatches: 0, lastRejectedAtMs: 0 }
      }, { headers: { 'x-coinflip-build': 'ba'.repeat(32), 'x-coinflip-instance': 'cbfc8d0b-a6fe-4670-a741-a53c85666535' } })
      if (pathname === '/api/beacon') return Response.json({ descriptor: ${JSON.stringify(prior)} })
      if (pathname === '/api/beacon/activity') return Response.json({})
      process.exit(3)
    }
    await import('${audit.href}')
  `], { encoding: 'utf8' })
  assert.equal(run.status, 2, run.stderr)
  const report = JSON.parse(run.stdout)
  assert.equal(report.restartReady, false)
  assert.deepEqual(report.pools, [{ id: 'elastic', failure: 'unapproved-activation' }])
  assert.deepEqual(report.blockers, ['default-pool-not-ready', 'missing-game-coverage', 'recent-check-required'])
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

test('binds all elastic slots, their order, treasury supply, equity and pinned activation', () => {
  const { state, report } = elastic()
  const vaults = poolVaults(state)
  assert.equal(vaults.length, 5)
  assert.equal(ledgerForVault(report, vaults), report)
  for (const patch of [{ gameHeads: report.gameHeads.toReversed() }, { gameHeads: [] },
    { supply: '120000' }, { equitySats: '99999' }, { siblingHead: report.gameHeads[0] }]) {
    assert.throws(() => ledgerForVault({ ...report, ...patch }, vaults))
  }
  assert.throws(() => poolVaults({ ...state, games: state.games.slice(1) }))
  assert.throws(() => poolVaults({ ...state, games: state.games.toReversed() }))
  const other = structuredClone(state)
  other.games[2].descriptor.bootstrapTxid = policy.activations.paired
  assert.throws(() => poolVaults(other), /pinned treasury/)
  assert.throws(() => poolVaults({ ...state, peer: state.games[0] }))
  assert.throws(() => poolVaults({ ...state, descriptor: { ...state.descriptor, beacon: { pairedDirect: 1 } } }))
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
  const path = mutinynetBeaconPath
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
  const checkpoints = t.mock.method(RestIndexerProvider.prototype, 'getVirtualTxs', async () => {
    throw new Error('An atomic admission has no separately funded order to discover')
  })
  const info = t.mock.method(RestOperatorProvider.prototype, 'getInfo', async () => { throw stop })
  await assert.rejects(inspectLiveWager(undefined, { lane: 'elastic' }), stop)
  assert.deepEqual(reads.mock.calls.map(call => new URL(call.arguments[0]).pathname), [path, path + '/activity'])
  report.gameHeads[2] = 'fa'.repeat(32)
  await assert.rejects(inspectLiveWager(undefined, { lane: 'elastic' }), /Pool game heads changed/)
  assert.equal(info.mock.callCount(), 1)
  assert.equal(checkpoints.mock.callCount(), 0)
})

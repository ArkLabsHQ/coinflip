import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { inspectLiveWager, originalWager, readArchivedPrimary } from './inspect-live-wager.mjs'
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

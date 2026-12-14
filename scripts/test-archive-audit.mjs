import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { inspectLiveWager, originalWager, readArchivedPrimary } from './inspect-live-wager.mjs'
import { mutinynet as policy } from './mutinynet-pools.mjs'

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
  const { primary, north, direct } = policy.activations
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
  await assert.rejects(inspectLiveWager(undefined, { lane: policy.defaultPool }), /pinned MutinyNet direct/)
  assert.equal(new URL(reads.mock.calls[3].arguments[0]).pathname, path)
  reads.mock.mockImplementation(async () => Response.json({ descriptor: { ...descriptor, bootstrapTxid: direct } }))
  assert.equal(await inspectLiveWager(undefined, { lane: policy.defaultPool }), undefined)

  await assert.rejects(inspectLiveWager(undefined, { lane: 'constructor' }), /pinned MutinyNet lane/)
  await assert.rejects(inspectLiveWager(originalWager, { lane: 'north', archivedPrimary: descriptor }), /primary lane/)
  assert.equal(reads.mock.callCount(), 5)
})

test('uses the funded Direct admission ID as the wager ID', async t => {
  const txid = 'aa'.repeat(32)
  const round = 23800000
  const state = {
    descriptor: { ...descriptor, bootstrapTxid: policy.activations.direct, beacon: { games: 2, directAdmission: 1 } },
    snapshot: { phase: 'funded', outpoint: { txid, vout: 0 }, batch: { round } },
  }
  const urls = []
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname
    urls.push(path)
    if (path === '/api/beacon') return Response.json(state)
    assert.equal(path, '/api/beacon/activity')
    return Response.json({ head: txid, events: [{ kind: 'admission', txid, round }] })
  })
  const checkpoints = t.mock.method(RestIndexerProvider.prototype, 'getVirtualTxs', async () => {
    throw new Error('An atomic admission has no separately funded order to discover')
  })
  const end = new Error('End before operator reads')
  t.mock.method(RestOperatorProvider.prototype, 'getInfo', async () => { throw end })
  await assert.rejects(inspectLiveWager(undefined, { lane: policy.defaultPool }), end)
  assert.equal(checkpoints.mock.callCount(), 0)
  assert.deepEqual(urls, ['/api/beacon', '/api/beacon/activity'])
})

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PoolCheckRequest, PoolEvidence } from './poolCheck'
import policy from './mutinynet.json'
import { MUTINYNET_PARTIAL_FILL } from './mutinynet'

const mocks = vi.hoisted(() => ({
  operator: vi.fn(),
  getInfo: vi.fn(),
  connect: vi.fn(),
  dispose: vi.fn(),
  inspectIndex: vi.fn(),
  verifyProof: vi.fn(),
  recoverCheckedAdmission: vi.fn(),
  recoverIndexedBeaconBatch: vi.fn(),
  recoverRetiredBeaconBatch: vi.fn(),
  readRetiredPoolActivity: vi.fn(),
  readPoolActivity: vi.fn(),
  matchesPoolActivity: vi.fn(),
}))
vi.mock('@arkade-os/sdk', async original => ({
  ...await original<object>(),
  RestOperatorProvider: class {
    constructor(url: string) { mocks.operator(url) }
    getInfo = mocks.getInfo
  },
  arkade: { Arkade: { connect: mocks.connect } },
}))
vi.mock('arkade-coinflip/dist/pool-indexer.js', () => ({ PoolIndexer: class {} }))
vi.mock('arkade-coinflip/dist/pool-activity.js', () => ({
  readPoolActivity: mocks.readPoolActivity,
  matchesPoolActivity: mocks.matchesPoolActivity,
  readRetiredPoolActivity: mocks.readRetiredPoolActivity,
  withCurrentPoolHistory: mocks.inspectIndex,
  PoolHeadChanged: class extends Error {},
  PoolReportMismatch: class extends Error {},
}))
vi.mock('arkade-coinflip/dist/quicknet-check.js', () => ({ verifyAdmissionRecovery: mocks.verifyProof }))
vi.mock('arkade-coinflip/beacon-vault', () => ({
  recoverCheckedAdmission: mocks.recoverCheckedAdmission,
  recoverIndexedBeaconBatch: mocks.recoverIndexedBeaconBatch,
  recoverRetiredBeaconBatch: mocks.recoverRetiredBeaconBatch,
}))
vi.mock('arkade-coinflip/beacon-market', () => ({}))

const outpoint = { txid: 'a'.repeat(64), vout: 0 }
const evidence = {
  descriptor: { network: 'mutinynet', operatorUrl: policy.operator, bootstrapTxid: policy.activations.elastic,
    controlAssetId: policy.shareAssets.elastic.slice(0, 64) + '0200', shareAssetId: policy.shareAssets.elastic,
    beacon: { games: 2, admissionProof: 1, directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1, partialFill: MUTINYNET_PARTIAL_FILL } },
  snapshot: { phase: 'idle', outpoint, readyForOperations: true, navSats: '50000', supply: '1000000' },
} as PoolEvidence
const admissionRecovery = { outpoint: outpoint.txid + ':0', rejectedAt: 1000, fundedAt: 2000, resumedAt: 3000 }
const request = { ...evidence, admissionRecovery }
const automatic = { ...evidence, checkedAdmissionAfter: admissionRecovery.rejectedAt }
const rejectedBatch = { txid: 'c'.repeat(64), round: 34_757_129 }
const fundedEvidence: PoolEvidence = {
  ...evidence,
  snapshot: {
    ...evidence.snapshot, phase: 'funded',
    batch: { round: rejectedBatch.round + 1, ticketsHex: '' },
  },
}
const client = { dispose: mocks.dispose }

let worker: {
  location: { hostname: string }
  postMessage: ReturnType<typeof vi.fn>
  onmessage?: (message: { data: { id: number; request: PoolCheckRequest } }) => Promise<void>
}

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  worker = { location: { hostname: policy.site }, postMessage: vi.fn() }
  vi.stubGlobal('self', worker)
  mocks.getInfo.mockResolvedValue({ network: 'mutinynet' })
  mocks.connect.mockResolvedValue(client)
  mocks.inspectIndex.mockImplementation((_client, _descriptor, _snapshot, inspect) => inspect())
  mocks.verifyProof.mockResolvedValue(true)
  await import('./poolCheck.worker')
})
afterEach(() => vi.unstubAllGlobals())

async function check(value: PoolCheckRequest, result: unknown) {
  await worker.onmessage!({ data: { id: 1, request: value } })
  expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({ id: 1, result })
}

it.each([true, false])('pins activity verification to each elastic game in order (current %s)', async current => {
  worker.location.hostname = 'localhost'
  mocks.getInfo.mockResolvedValue({ network: 'regtest' })
  const genesis = 'aa'.repeat(32)
  const descriptor = { ...evidence.descriptor, network: 'regtest', operatorUrl: 'http://localhost:7070',
    controlAssetId: genesis + '0000', shareAssetId: genesis + '0100',
    beacon: { ...evidence.descriptor.beacon, directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1 } } as const
  const snapshot = { ...evidence.snapshot, activeCount: 2, navSats: '50000', supply: '1000000' }
  const gameSnapshots = [1, 2, 3, 4].map(i => ({ ...snapshot, activeCount: undefined, navSats: i > 2 ? '0' : '10000',
    outpoint: { txid: String(i).repeat(64), vout: 1 } }))
  const ids = gameSnapshots.map(game => game.outpoint.txid)
  const activity = { head: snapshot.outpoint.txid, gameHeads: current ? ids : ids.reverse() }
  mocks.readPoolActivity.mockResolvedValue(activity)
  mocks.matchesPoolActivity.mockReturnValue(true)
  await check({ descriptor, snapshot, gameSnapshots, activity } as PoolCheckRequest, current ? 'verified' : 'mismatch')
  expect(mocks.readPoolActivity).toHaveBeenCalledTimes(current ? 1 : 0)
})

it('verifies retirement and returns the indexed final withdrawal report without a snapshot', async () => {
  const retirement = { lastIdleTxid: outpoint.txid, burnTxid: 'b'.repeat(64), supply: '0', equitySats: '0' }
  mocks.readRetiredPoolActivity.mockResolvedValue(retirement)
  await check({ descriptor: evidence.descriptor, retirement: true }, { retirement })
  expect(mocks.operator).toHaveBeenCalledExactlyOnceWith(policy.operator)
  expect(mocks.readRetiredPoolActivity).toHaveBeenCalledExactlyOnceWith(client, evidence.descriptor)
  expect(mocks.dispose).toHaveBeenCalledTimes(1)
})

it('requires a verified final spend to report retirement', async () => {
  mocks.readRetiredPoolActivity.mockRejectedValue(new Error('No unique final vault spend'))
  await check({ descriptor: evidence.descriptor, retirement: true }, 'unavailable')
  expect(mocks.readRetiredPoolActivity).toHaveBeenCalledExactlyOnceWith(client, evidence.descriptor)
  expect(mocks.dispose).toHaveBeenCalledTimes(1)
})

it.each([
  { ...evidence.descriptor, operatorUrl: 'https://other.invalid' },
  { ...evidence.descriptor, bootstrapTxid: 'b'.repeat(64) },
])('rejects unauthorized retirement requests before connecting %#', async descriptor => {
  await check({ descriptor, retirement: true }, 'mismatch')
  expect(mocks.getInfo).not.toHaveBeenCalled()
  expect(mocks.readRetiredPoolActivity).not.toHaveBeenCalled()
})

it('verifies the recovery proof and current vault history through the pinned operator', async () => {
  await check(request, 'verified')
  expect(mocks.operator).toHaveBeenCalledExactlyOnceWith(policy.operator)
  expect(mocks.inspectIndex).toHaveBeenCalledExactlyOnceWith(client, evidence.descriptor, evidence.snapshot, expect.any(Function))
  expect(mocks.verifyProof).toHaveBeenCalledExactlyOnceWith(client, admissionRecovery)
  expect(mocks.dispose).toHaveBeenCalledTimes(1)
})

it.each([
  { ...request, descriptor: { ...evidence.descriptor, operatorUrl: 'https://other.invalid' } },
  { ...request, descriptor: { ...evidence.descriptor, bootstrapTxid: 'b'.repeat(64) } },
  { ...request, descriptor: { ...evidence.descriptor, beacon: { ...evidence.descriptor.beacon, admissionProof: undefined } } },
  { ...request, descriptor: { ...evidence.descriptor, beacon: { ...evidence.descriptor.beacon, drand: 'evmnet' as const } } },
  { ...request, admissionRecovery: { ...admissionRecovery, drand: 'evmnet' as const } },
  { ...request, snapshot: { ...evidence.snapshot, phase: 'funded' as const } },
  { ...request, snapshot: { ...evidence.snapshot, outpoint: { ...outpoint, vout: 3 } } },
  { ...request, descriptor: { ...evidence.descriptor, beacon: { ...evidence.descriptor.beacon, partialFill: undefined } } },
])('rejects unauthorized activation, network endpoint or vault state before connecting %#', async candidate => {
  await check(candidate, 'mismatch')
  expect(mocks.getInfo).not.toHaveBeenCalled()
  expect(mocks.inspectIndex).not.toHaveBeenCalled()
  expect(mocks.verifyProof).not.toHaveBeenCalled()
})

it('accepts a carried idle head on its own control output for recovery', async () => {
  await check({ ...request, snapshot: { ...evidence.snapshot, outpoint: { ...outpoint, vout: 2 } } }, 'verified')
  expect(mocks.inspectIndex).toHaveBeenCalledOnce()
})

it('reports a mismatch when the indexed compatibility proof is invalid', async () => {
  mocks.verifyProof.mockResolvedValue(false)
  await check(request, 'mismatch')
  expect(mocks.dispose).toHaveBeenCalledTimes(1)
})

it('reports a changed vault when the requested head is no longer current', async () => {
  const { PoolHeadChanged } = await import('arkade-coinflip/dist/pool-activity.js')
  mocks.inspectIndex.mockRejectedValue(new PoolHeadChanged())
  await check(request, 'changed')
  expect(mocks.dispose).toHaveBeenCalledTimes(1)
})

it('verifies the exact earlier batch against a later funded vault', async () => {
  mocks.recoverIndexedBeaconBatch.mockResolvedValue([{ txid: 'd'.repeat(64), round: rejectedBatch.round }])
  await check({ ...fundedEvidence, rejectedBatch }, 'verified')
  expect(mocks.recoverIndexedBeaconBatch).toHaveBeenCalledExactlyOnceWith(
    client, evidence.descriptor, fundedEvidence.snapshot, rejectedBatch, expect.any(Function),
  )
  expect(mocks.dispose).toHaveBeenCalledTimes(1)
})

it('returns only the funded outputs verified by indexed recovery', async () => {
  const aliases = ['b'.repeat(64), rejectedBatch.txid]
  mocks.recoverIndexedBeaconBatch.mockImplementation(async (_client, _descriptor, _snapshot, _rejectedBatch, verified) => {
    verified?.(aliases)
    return [{ txid: 'd'.repeat(64), round: rejectedBatch.round }]
  })
  await check({ ...fundedEvidence, rejectedBatch }, { verifiedBatchTxids: aliases })
})

it('does not forward aliases when replay returns no receipts', async () => {
  mocks.recoverIndexedBeaconBatch.mockImplementation(async (_client, _descriptor, _snapshot, _rejectedBatch, verified) => {
    verified?.([rejectedBatch.txid])
    return []
  })
  await check({ ...fundedEvidence, rejectedBatch }, 'unavailable')
})

it.each([[], undefined])('keeps the rejection when the later funded vault lacks verified receipts %#', async receipts => {
  mocks.recoverIndexedBeaconBatch.mockResolvedValue(receipts)
  await check({ ...fundedEvidence, rejectedBatch }, 'unavailable')
})

it('requires a canonical retirement and verifies the rejected batch without a snapshot', async () => {
  const aliases = ['b'.repeat(64), rejectedBatch.txid]
  mocks.recoverRetiredBeaconBatch.mockImplementation(async (_client, _descriptor, _batch, verified) => {
    verified?.(aliases)
    return [{ txid: 'd'.repeat(64), round: rejectedBatch.round }]
  })
  await check({ descriptor: evidence.descriptor, retiredBatch: rejectedBatch }, { verifiedBatchTxids: aliases })
  expect(mocks.recoverRetiredBeaconBatch).toHaveBeenCalledExactlyOnceWith(
    client, evidence.descriptor, rejectedBatch, expect.any(Function),
  )
  expect(mocks.recoverIndexedBeaconBatch).not.toHaveBeenCalled()
  expect(mocks.dispose).toHaveBeenCalledTimes(1)
})

it.each([{ aliases: [] }, { aliases: ['b'.repeat(64)] }, { aliases: undefined }])('discards incomplete terminal batch evidence %#', async ({ aliases }) => {
  mocks.recoverRetiredBeaconBatch.mockImplementation(async (_client, _descriptor, _batch, verified) => {
    if (aliases) verified?.(aliases)
    return [{ txid: 'd'.repeat(64), round: rejectedBatch.round }]
  })
  await check({ descriptor: evidence.descriptor, retiredBatch: rejectedBatch }, 'unavailable')
})

it('discards terminal aliases when no receipts verify', async () => {
  mocks.recoverRetiredBeaconBatch.mockImplementation(async (_client, _descriptor, _batch, verified) => {
    verified?.([rejectedBatch.txid])
    return []
  })
  await check({ descriptor: evidence.descriptor, retiredBatch: rejectedBatch }, 'unavailable')
})

it.each([
  { descriptor: { ...evidence.descriptor, operatorUrl: 'https://other.invalid' }, retiredBatch: rejectedBatch },
  { descriptor: { ...evidence.descriptor, bootstrapTxid: 'b'.repeat(64) }, retiredBatch: rejectedBatch },
  ...[
    { ...rejectedBatch, txid: rejectedBatch.txid + '\n' },
    { ...rejectedBatch, txid: 'bad' },
    { ...rejectedBatch, round: 0x100000000 },
    { ...rejectedBatch, round: 0 },
  ].map(retiredBatch => ({ descriptor: evidence.descriptor, retiredBatch })),
])('rejects invalid retired batch requests before connecting %#', async candidate => {
  await check(candidate, 'mismatch')
  expect(mocks.getInfo).not.toHaveBeenCalled()
  expect(mocks.recoverRetiredBeaconBatch).not.toHaveBeenCalled()
})

it('does not verify a stale funded head', async () => {
  const { PoolHeadChanged } = await import('arkade-coinflip/dist/pool-activity.js')
  mocks.recoverIndexedBeaconBatch.mockRejectedValue(new PoolHeadChanged())
  await check({ ...fundedEvidence, rejectedBatch }, 'changed')
})

it.each([
  { ...fundedEvidence.snapshot, batch: undefined },
  { ...fundedEvidence.snapshot, outpoint: { ...outpoint, txid: rejectedBatch.txid } },
  ...[rejectedBatch.round - 1, rejectedBatch.round, 0x100000000].map(round => ({
    ...fundedEvidence.snapshot, batch: { round, ticketsHex: '' },
  })),
])('rejects a funded head without a distinct later round %#', async snapshot => {
  await check({ ...fundedEvidence, snapshot, rejectedBatch }, 'mismatch')
  expect(mocks.getInfo).not.toHaveBeenCalled()
})

it('requires a verified settled admission after the exact observed cutoff', async () => {
  mocks.recoverCheckedAdmission.mockResolvedValue([{ txid: outpoint.txid }])
  await check(automatic, 'verified')
  expect(mocks.operator).toHaveBeenCalledExactlyOnceWith(policy.operator)
  expect(mocks.recoverCheckedAdmission).toHaveBeenCalledExactlyOnceWith(
    client, evidence.descriptor, evidence.snapshot, automatic.checkedAdmissionAfter,
  )
  expect(mocks.verifyProof).not.toHaveBeenCalled()
  expect(mocks.dispose).toHaveBeenCalledTimes(1)
})

it.each([[], undefined])('reports unavailable when indexed recovery has no receipts %#', async receipts => {
  mocks.recoverCheckedAdmission.mockResolvedValue(receipts)
  await check(automatic, 'unavailable')
})

it.each([
  { ...automatic, descriptor: { ...evidence.descriptor, bootstrapTxid: 'b'.repeat(64) } },
  { ...automatic, descriptor: { ...evidence.descriptor, beacon: { ...evidence.descriptor.beacon, admissionProof: undefined } } },
  { ...automatic, snapshot: { ...evidence.snapshot, readyForOperations: false } },
  { ...automatic, snapshot: { ...evidence.snapshot, phase: 'funded' as const } },
  { ...automatic, checkedAdmissionAfter: 1.1 },
  { ...automatic, checkedAdmissionAfter: 0 },
])('rejects unusable automatic recovery claims before index reads %#', async candidate => {
  await check(candidate, 'mismatch')
  expect(mocks.getInfo).not.toHaveBeenCalled()
  expect(mocks.recoverCheckedAdmission).not.toHaveBeenCalled()
})

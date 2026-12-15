import type { arkade } from '@arkade-os/sdk'
import { reportedPoolWatch, WATCH_REFRESH_MS } from 'arkade-coinflip'
import { PoolHeadChanged, readPoolActivity, type PoolActivityReport } from 'arkade-coinflip/dist/pool-activity.js'
import { createPoolGameVault, poolGameSnapshot, poolInputPolicy, readPoolSnapshot, type PoolGamePosition } from 'arkade-coinflip/dist/pool-game-vault.js'
import {
  defaultStakeLimits, inspectPoolReadiness, reportedProofRejection, summarizePoolReadiness, type PoolReadinessClaim,
} from 'arkade-coinflip/dist/pool-readiness.js'

jest.mock('arkade-coinflip/dist/pool-game-vault.js', () => ({
  ...jest.requireActual('arkade-coinflip/dist/pool-game-vault.js'),
  createPoolGameVault: jest.fn(), readPoolSnapshot: jest.fn(),
}))
jest.mock('arkade-coinflip/dist/pool-activity.js', () => ({
  ...jest.requireActual('arkade-coinflip/dist/pool-activity.js'),
  readPoolActivity: jest.fn(),
}))

it('derives the recovery margin from the actual time-based exit delay and rejects block delays', () => {
  const policy = (delay: bigint) => poolInputPolicy({ serverExitDelay: delay } as arkade.Arkade)
  expect(policy(1536n)).toEqual({ minTTL: 6000, recoveryMarginSeconds: 2400 })
  expect(policy(86528n)).toEqual({ minTTL: 90428, recoveryMarginSeconds: 86828 })
  for (const invalid of [0n, 144n, 513n, 33553920n]) expect(() => policy(invalid)).toThrow(/exit delay/)
})

it('requires the enforced 6000-second lifetime plus the quote horizon before advertising new operations', () => {
  const now = 1_900_000_000_000, clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  const position = (seconds?: number): PoolGamePosition => ({ coin: { txid: '11'.repeat(32), vout: 0, value: 1330,
    ...(seconds === undefined ? {} : { expiresAt: new Date(now + seconds * 1000) }) }, sourceTx: new Uint8Array(),
  state: { navSats: 1000n, supply: 100n, phase: 'idle' } })
  try {
    expect(poolGameSnapshot(position(6061)).readyForOperations).toBe(true)
    for (const remaining of [undefined, 3601, 5000, 6000, 6060]) {
      const snapshot = poolGameSnapshot(position(remaining))
      expect(snapshot.readyForOperations).toBe(false)
      expect(snapshot.recoveryReason).toMatch(/renewal/)
    }
    const production = { ...position(90488), minimumInputLifetimeSeconds: 90428, recoveryMarginSeconds: 86828 }
    expect(poolGameSnapshot(production)).toMatchObject({ readyForOperations: false, requiredLifetimeSeconds: 90428, recoveryMarginSeconds: 86828 })
    production.coin.expiresAt = new Date(now + 90489_000)
    expect(poolGameSnapshot(production).readyForOperations).toBe(true)
    expect(poolGameSnapshot(position(6061))).toMatchObject({ admissionClosesAt: now + 1000, rescueOpensAt: now + 61_000 })
    expect(poolGameSnapshot({ ...position(-60), coin: { ...position(-60).coin, isSwept: true } as PoolGamePosition['coin'] }))
      .toMatchObject({ readyForOperations: false, admissionClosesAt: null, rescueOpensAt: now - 6_060_000 })
  } finally { clock.mockRestore() }
})

const now = Date.parse('2026-12-12T23:17:00Z')
const terms = { minHouseEdgeBps: 100, maxStakeBps: 2000, operatorFeeBps: 0 as const }
const client = { indexer: {} } as unknown as arkade.Arkade
const txid = (sequence: number) => sequence.toString(16).padStart(64, '0')

function fixture(equity = 160_000) {
  const head = txid(3), genesis = txid(1)
  const supply = String(BigInt(equity) * 1_000_000n)
  const expiresAt = now + 86_400_000
  const state: PoolReadinessClaim = {
    status: 'ready',
    descriptor: {
      version: 1, name: 'Elastic', network: 'mutinynet', operatorUrl: 'https://operator.invalid',
      controlAssetId: genesis + '0000', shareAssetId: genesis + '0100', bootstrapTxid: txid(2),
      operatorPubkey: txid(4), operatorPayoutPkScript: '5120' + txid(4), checkpointPsbts: ['', ''],
      ...terms, beacon: { games: 2, admissionProof: 1, atomicLiquidity: 1, depositFeeBps: 50, withdrawalFeeBps: 75,
        directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1, drand: 'evmnet' },
    },
    snapshot: {
      outpoint: { txid: head, vout: 0 }, phase: 'idle', activeCount: 0, navSats: String(equity), supply, valueSats: String(equity + 330),
      expiresAt, expiresAtHeight: null, admissionClosesAt: expiresAt - 6_060_000, rescueOpensAt: expiresAt - 6_000_000,
      readyForOperations: true, requiredLifetimeSeconds: 6000, recoveryMarginSeconds: 2400,
    },
  }
  const watch = { version: 1, txid: head, vout: 0, phase: 'idle', status: 'registered', checkedAt: now } as const
  state.renewalWatch = watch
  const activity: PoolActivityReport = {
    head, gameHeads: Array(4).fill(txid(2)), equitySats: String(equity), supply, initialSupply: supply, initialSats: String(equity), depositsSats: '0', withdrawalsSats: '0',
    feesSats: '0', stakedSats: '0', paidSats: '0', gamePnlSats: '0', lockedStakeSats: '0', events: [],
  }
  const inspect = (claim = state, reported = activity) => {
    const pkScript = Uint8Array.from(Buffer.from('5120' + txid(5), 'hex'))
    jest.mocked(createPoolGameVault).mockReturnValueOnce({ pkScript } as ReturnType<typeof createPoolGameVault>)
    jest.mocked(readPoolSnapshot).mockResolvedValueOnce(state.snapshot)
    jest.mocked(readPoolActivity).mockResolvedValue(activity)
    return inspectPoolReadiness(client, claim, reported)
  }
  return { state, watch, activity, inspect }
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.spyOn(Date, 'now').mockReturnValue(now)
})
afterEach(() => jest.restoreAllMocks())

it.each<[number, number[]]>([
  [100_000, [1347, 20000, 12195, 2890, 6757, 320]],
  [160_000, [2156, 32000, 19512, 4624, 10811, 513]],
  [40_000, [539, 8000, 4878, 1156, 2703, 128]],
])('quotes six default picks at %i sats of equity', (equity, expected) => {
  const limits = defaultStakeLimits(equity, terms)
  expect(limits.map(row => row.game)).toEqual(['slots', 'coin', 'dice', 'wheel', 'rocket', 'lottery'])
  expect(limits.map(row => row.maxStakeSats)).toEqual(expected)
})

it('keeps an unresolved rejected batch distinct from the latest transient operator error', async () => {
  const pool = fixture(100_000)
  const rejectedBatch = { txid: txid(72), round: 34757129 }
  const indexed = await pool.inspect({ ...pool.state, rejectedBatch })
  expect(indexed.blockers).toContain('keeper-not-ready')
  expect(indexed.keeperPriorityAt).toBe(pool.state.snapshot.expiresAt! - 6_000_000)
  const report = summarizePoolReadiness({ id: 'elastic', indexed }, now)
  expect(report.reportingProofRejection).toEqual(['elastic'])
  expect(report.checkedIdle).toEqual([])
})

it('retains explicit operator refusal when a vault is unavailable or moves during verification', async () => {
  const rejectedBatch = { txid: txid(72), round: 34757129 }
  const outage = { id: 'elastic', failure: 'no-snapshot', reportedProofRejection: reportedProofRejection({ rejectedBatch }) } as const
  const report = summarizePoolReadiness(outage, now)
  expect(report.reportingProofRejection).toEqual(['elastic'])
  expect(report.checkedIdle).toEqual([])
  expect(report.pools).toEqual([outage])
  const earlier = reportedProofRejection({ admissionPause: 'unsupported-proof' })
  const indexed = await fixture().inspect()
  const moved = summarizePoolReadiness({ id: 'elastic', indexed, reportedProofRejection: earlier }, now)
  expect(moved.reportingProofRejection).toEqual(['elastic'])
  expect(moved.checkedIdle).toEqual([])
  expect(reportedProofRejection({ settlementIssue: 'unsupported-proof' })).toEqual({ settlementIssue: 'unsupported-proof' })
  expect(reportedProofRejection({ admissionPause: 'recovery-only', settlementIssue: 'proof-unavailable' })).toBeUndefined()
  expect(reportedProofRejection({ rejectedBatch: { ...rejectedBatch, txid: 'bad' } })).toBeUndefined()
  expect(reportedProofRejection({ rejectedBatch: { ...rejectedBatch, round: 0 } })).toBeUndefined()
})

it('requires the pinned Elastic activation before counting verified game capacity', async () => {
  const indexed = { ...await fixture().inspect(), limitsIfIdle: defaultStakeLimits(100_000, terms) }
  const row = { id: 'elastic', indexed } as const
  const ready = summarizePoolReadiness(row, now, indexed.bootstrapTxid)
  expect(ready.checkedIdle).toEqual(['elastic'])
  expect(ready.coverage.map(game => game.pools)).toEqual([
    ['elastic'], ['elastic'], ['elastic'], ['elastic'], ['elastic'], [],
  ])
  const unapproved = summarizePoolReadiness(row, now, txid(999))
  expect(unapproved.checkedIdle).toEqual([])
  expect(unapproved.pools).toMatchObject([{ indexed: { blockers: ['unapproved-activation'] } }])
})

it('does not count the treasury itself as game capacity', async () => {
  const indexed = await fixture().inspect()
  const report = summarizePoolReadiness({ id: 'elastic', indexed }, now)
  expect(report.checkedIdle).toEqual([])
  expect(report.coverage.every(row => !row.pools.length)).toBe(true)
  expect(report.pools).toMatchObject([{ indexed: { equitySats: '160000', blockers: ['insufficient-equity'] } }])
})

it('rejects a game presented as the treasury before replaying history', async () => {
  const { state, inspect } = fixture()
  const controlAssetId = state.descriptor.shareAssetId.slice(0, 64) + '0200'
  await expect(inspect({ ...state, descriptor: { ...state.descriptor, controlAssetId } })).rejects.toThrow('Elastic treasury')
  expect(readPoolActivity).not.toHaveBeenCalled()
})

it('requires a current renewal report for the indexed head and phase', async () => {
  const pool = fixture()
  const { snapshot } = pool.state
  const changes = [{ txid: txid(999) }, { vout: 1 }, { phase: 'funded' as const }]
  for (const change of changes) {
    const claim = { ...pool.state, renewalWatch: { ...pool.watch, ...change } }
    expect(reportedPoolWatch(claim, snapshot, now)).toBeUndefined()
    expect((await pool.inspect(claim)).blockers).toEqual(['renewal-unconfirmed'])
  }
  const stale = { ...pool.state, renewalWatch: { ...pool.watch, checkedAt: now - WATCH_REFRESH_MS } }
  expect(reportedPoolWatch(stale, snapshot, now)).toEqual({ status: 'stale', checkedAt: now - WATCH_REFRESH_MS })
  expect((await pool.inspect(stale)).blockers).toEqual(['renewal-unconfirmed'])
  expect((await pool.inspect()).reportedWatch).toEqual({ status: 'registered', checkedAt: now })
})

it('requires reconciled history and discards a moving head', async () => {
  const pool = fixture()
  expect((await pool.inspect(pool.state, { ...pool.activity, depositsSats: '1' })).blockers).toEqual(['activity-mismatch'])
  const changed = { ...pool.state.snapshot, activeCount: 1 }
  await expect(pool.inspect({ ...pool.state, snapshot: changed })).rejects.toThrow('Indexed state differs')
  const snapshot = { ...pool.state.snapshot, outpoint: { txid: txid(999), vout: 0 } }
  await expect(pool.inspect({ ...pool.state, snapshot })).rejects.toBeInstanceOf(PoolHeadChanged)
})

it('excludes a pool once its admission cutoff passes and preserves a wholly offline audit', async () => {
  const indexed = { ...await fixture().inspect(), limitsIfIdle: defaultStakeLimits(160_000, terms) }
  const offline = { id: 'elastic', failure: 'Pool is offline' } as const
  const missing = summarizePoolReadiness(offline, now)
  expect(missing.pools).toEqual([offline])
  expect(missing.checkedIdle).toEqual([])
  expect(missing.coverage.every(row => row.pools.length === 0)).toBe(true)
  const stale = summarizePoolReadiness({ id: 'elastic', indexed }, now + WATCH_REFRESH_MS)
  expect(stale.checkedIdle).toEqual([])
  expect(stale.pools[0]).toMatchObject({ indexed: { blockers: ['renewal-unconfirmed'] } })
  const elapsed = summarizePoolReadiness({ id: 'elastic', indexed }, indexed.admissionClosesAt!)
  expect(elapsed.checkedIdle).toEqual([])
  expect(elapsed.pools[0]).toEqual({ id: 'elastic', indexed: { ...indexed, blockers: ['short-lifetime', 'renewal-unconfirmed'] } })
})

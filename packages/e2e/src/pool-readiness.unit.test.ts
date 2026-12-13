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

function fixture(sequence: number, equity: number) {
  const head = txid(sequence * 10 + 3), genesis = txid(sequence * 10 + 1)
  const supply = String(BigInt(equity) * 1_000_000n)
  const expiresAt = now + 86_400_000
  const state: PoolReadinessClaim = {
    status: 'ready',
    descriptor: {
      version: 1, name: 'Arcade ' + sequence, network: 'mutinynet', operatorUrl: 'https://operator.invalid',
      controlAssetId: genesis + ':0', shareAssetId: genesis + ':1', bootstrapTxid: txid(sequence * 10 + 2),
      operatorPubkey: txid(sequence), operatorPayoutPkScript: '5120' + txid(sequence), checkpointPsbts: ['', ''],
      ...terms, beacon: { games: 2, admissionProof: 1, atomicLiquidity: 1, depositFeeBps: 50, withdrawalFeeBps: 75 },
    },
    snapshot: {
      outpoint: { txid: head, vout: 0 }, phase: 'idle', navSats: String(equity), supply, valueSats: String(equity + 330),
      expiresAt, expiresAtHeight: null, admissionClosesAt: expiresAt - 6_060_000, rescueOpensAt: expiresAt - 6_000_000,
      readyForOperations: true, requiredLifetimeSeconds: 6000, recoveryMarginSeconds: 2400,
    },
  }
  const watch = { version: 1, txid: head, vout: 0, phase: 'idle', status: 'registered', checkedAt: now } as const
  state.renewalWatch = watch
  const activity: PoolActivityReport = {
    head, supply, initialSupply: supply, initialSats: String(equity), depositsSats: '0', withdrawalsSats: '0',
    feesSats: '0', stakedSats: '0', paidSats: '0', gamePnlSats: '0', lockedStakeSats: '0', events: [],
  }
  const inspect = (claim = state, reported = activity) => {
    const pkScript = Uint8Array.from(Buffer.from('5120' + txid(sequence), 'hex'))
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
  const pool = fixture(1, 100_000)
  const rejectedBatch = { txid: txid(72), round: 34757129 }
  const indexed = await pool.inspect({ ...pool.state, rejectedBatch })
  expect(indexed.blockers).toContain('keeper-not-ready')
  expect(indexed.keeperPriorityAt).toBe(pool.state.snapshot.expiresAt! - 6_000_000)
  const report = summarizePoolReadiness([{ id: 'primary', indexed }], now)
  expect(report.reportingProofRejection).toEqual(['primary'])
  expect(report.checkedIdle).toEqual([])
})

it('retains explicit operator refusal when a vault is unavailable or moves during verification', async () => {
  const active = await fixture(1, 160_000).inspect()
  const moved = await fixture(2, 160_000).inspect()
  const rejectedBatch = { txid: txid(72), round: 34757129 }
  const outage = { id: 'east', failure: 'no-snapshot', reportedProofRejection: reportedProofRejection({ rejectedBatch }) }
  const earlier = reportedProofRejection({ admissionPause: 'unsupported-proof' })
  const report = summarizePoolReadiness([
    { id: 'north', indexed: active }, outage,
    { id: 'south', indexed: moved, reportedProofRejection: earlier },
    { id: 'west', failure: 'unexpected-operator' },
  ], now)
  expect(report.reportingProofRejection).toEqual(['east', 'south'])
  expect(report.checkedIdle).toEqual(['north'])
  expect(report.coverage.every(row => row.pools.join() === 'north')).toBe(true)
  expect(report.pools).toContainEqual(outage)
  expect(reportedProofRejection({ settlementIssue: 'unsupported-proof' })).toEqual({ settlementIssue: 'unsupported-proof' })
  expect(reportedProofRejection({ admissionPause: 'recovery-only', settlementIssue: 'proof-unavailable' })).toBeUndefined()
  expect(reportedProofRejection({ rejectedBatch: { ...rejectedBatch, txid: 'bad' } })).toBeUndefined()
  expect(reportedProofRejection({ rejectedBatch: { ...rejectedBatch, round: 0 } })).toBeUndefined()
})

it('reports inspected vaults and requires an exact activation pin per public lane to count readiness', async () => {
  const north = await fixture(1, 160_000).inspect()
  const south = await fixture(2, 160_000).inspect()
  const west = await fixture(3, 160_000).inspect()
  const rows = [{ id: 'north', indexed: north }, { id: 'south', indexed: south }, { id: 'west', indexed: west }]
  const report = summarizePoolReadiness(rows, now, { north: north.bootstrapTxid, south: west.bootstrapTxid })
  expect(report.checkedIdle).toEqual(['north'])
  expect(report.pools).toEqual([
    rows[0], { id: 'south', indexed: { ...south, blockers: ['unapproved-activation'] } },
    { id: 'west', indexed: { ...west, blockers: ['unapproved-activation'] } },
  ])
  expect(summarizePoolReadiness(rows, now).checkedIdle).toEqual(['north', 'south', 'west'])
})

it('counts only checked MutinyNet vaults with atomic liquidity toward restart readiness', async () => {
  const first = fixture(1, 160_000)
  const second = fixture(2, 160_000)
  const oldVault = (pool: ReturnType<typeof fixture>, network = 'mutinynet') => pool.inspect({
    ...pool.state, descriptor: { ...pool.state.descriptor, network,
      beacon: { ...pool.state.descriptor.beacon, atomicLiquidity: undefined } },
  })
  const firstLegacy = await oldVault(first)
  const secondLegacy = await oldVault(second)
  const mixed = await fixture(3, 100_000).inspect()
  const report = summarizePoolReadiness([
    { id: 'legacy-a', indexed: firstLegacy }, { id: 'legacy-b', indexed: secondLegacy }, { id: 'mixed', indexed: mixed },
  ], now)
  expect(report.checkedIdle).toEqual(['mixed'])
  expect(report.coverage.map(({ pools }) => pools)).toEqual([
    ['mixed'], ['mixed'], ['mixed'], ['mixed'], ['mixed'], [],
  ])
  expect(report.pools[0]).toMatchObject({
    indexed: { checkedAdmission: true, equitySats: '160000', gamePnlSats: '0', blockers: ['non-atomic-liquidity'] },
  })
  expect(report.pools[1]).toMatchObject({ indexed: { checkedAdmission: true, blockers: ['non-atomic-liquidity'] } })
  expect(summarizePoolReadiness([{ id: 'local', indexed: await oldVault(first, 'regtest') }], now).checkedIdle)
    .toEqual(['local'])
})

it('preserves original recovery and offline rows while reporting an independent pool for each game', async () => {
  const original = fixture(1, 100_000)
  const primary = await original.inspect({
    ...original.state, status: 'paused', admissionPause: 'recovery-only', settlementIssue: 'unsupported-proof',
    descriptor: { ...original.state.descriptor, beacon: { ...original.state.descriptor.beacon,
      admissionProof: undefined, atomicLiquidity: undefined } },
  })
  expect(primary.blockers).toEqual(['unchecked-admission', 'non-atomic-liquidity', 'keeper-not-ready'])
  const north = await fixture(2, 160_000).inspect()
  const south = await fixture(3, 40_000).inspect()
  const offline = { id: 'east', failure: 'Pool is offline' }
  const report = summarizePoolReadiness([
    { id: 'primary', indexed: primary }, { id: 'north', indexed: north }, { id: 'south', indexed: south }, offline,
  ], now)
  expect(report.checkedIdle).toEqual(['north', 'south'])
  expect(report.reportingProofRejection).toEqual(['primary'])
  expect(report.coverage.map(({ pools }) => pools)).toEqual([
    ['north', 'south'], ['north', 'south'], ['north', 'south'], ['north', 'south'], ['north', 'south'], ['north'],
  ])
  expect(report.pools).toContainEqual(offline)
})

it.each(['asset', 'script', 'head'] as const)('excludes pools with a shared %s while preserving other lanes', async collision => {
  const first = await fixture(11, 160_000).inspect()
  const second = await fixture(13, 160_000).inspect()
  const independent = await fixture(14, 160_000).inspect()
  if (collision === 'asset') second.shareAssetId = first.controlAssetId.toUpperCase()
  if (collision === 'script') second.script = first.script
  if (collision === 'head') second.outpoint = first.outpoint
  const report = summarizePoolReadiness([
    { id: 'primary', indexed: first }, { id: 'alias', indexed: second }, { id: 'north', indexed: independent },
  ], now)
  expect(report.checkedIdle).toEqual(['north'])
  expect(report.pools.slice(0, 2)).toEqual([
    { id: 'primary', indexed: { ...first, blockers: ['shared-vault'] } },
    { id: 'alias', indexed: { ...second, blockers: ['shared-vault'] } },
  ])
})

it('requires a current renewal report for the indexed head and phase', async () => {
  const pool = fixture(1, 160_000)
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
  const pool = fixture(1, 160_000)
  expect((await pool.inspect(pool.state, { ...pool.activity, depositsSats: '1' })).blockers).toEqual(['activity-mismatch'])
  const snapshot = { ...pool.state.snapshot, outpoint: { txid: txid(999), vout: 0 } }
  await expect(pool.inspect({ ...pool.state, snapshot })).rejects.toBeInstanceOf(PoolHeadChanged)
})

it('excludes a pool once its admission cutoff passes and preserves a wholly offline audit', async () => {
  const indexed = await fixture(1, 160_000).inspect()
  const offline = [{ id: 'east', failure: 'Pool is offline' }, { id: 'west', failure: 'No indexed pool' }]
  const missing = summarizePoolReadiness(offline, now)
  expect(missing.pools).toEqual(offline)
  expect(missing.checkedIdle).toEqual([])
  expect(missing.coverage.every(row => row.pools.length === 0)).toBe(true)
  const stale = summarizePoolReadiness([{ id: 'primary', indexed }], now + WATCH_REFRESH_MS)
  expect(stale.checkedIdle).toEqual([])
  expect(stale.pools[0]).toMatchObject({ indexed: { blockers: ['renewal-unconfirmed'] } })
  const elapsed = summarizePoolReadiness([{ id: 'primary', indexed }, ...offline], indexed.admissionClosesAt!)
  expect(elapsed.checkedIdle).toEqual([])
  expect(elapsed.pools[0]).toEqual({ id: 'primary', indexed: { ...indexed, blockers: ['short-lifetime', 'renewal-unconfirmed'] } })
})

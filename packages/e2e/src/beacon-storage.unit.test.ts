import Database from 'better-sqlite3'
import { SettlementEventType as EventType } from '@arkade-os/sdk'
import type { PoolRenewalJournal, PoolRenewalReceipt } from 'arkade-coinflip/dist/pool-game-vault.js'
import { POOL_SCHEMA, SQLitePoolRepository, migrateArcadePool } from 'arkade-coinflip-server/dist/pool/repository.js'

const vault = { beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75 } }
const plan = { name: 'Arcade regtest', initialNavSats: '100000', ...vault }
const journal = { version: 1, optionsHash: 'bb'.repeat(32), genesis: { arkTxid: 'cc'.repeat(32), arkTx: 'signed genesis PSBT' } }

async function withStorage(test: (db: Database.Database, repo: SQLitePoolRepository, migrate: () => Promise<void>) => Promise<void>) {
  const db = new Database(':memory:')
  try {
    db.exec(POOL_SCHEMA)
    db.exec(`
      CREATE TABLE pool_bootstrap (
        id INTEGER PRIMARY KEY,
        status TEXT NOT NULL,
        request_json TEXT NOT NULL,
        descriptor_json TEXT,
        journal_json TEXT,
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE pool_operations (
        operation_id TEXT PRIMARY KEY,
        operation_kind TEXT NOT NULL,
        head_txid TEXT NOT NULL,
        head_vout INTEGER NOT NULL,
        ark_txid TEXT NOT NULL,
        status TEXT NOT NULL,
        renewal_journal_json TEXT,
        renewal_session_json TEXT,
        renewal_replay_json TEXT,
        renewal_receipt_json TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
    const sql = {
      run: async (query: string, values: unknown[] = []) => { db.prepare(query).run(...values) },
      get: async <T>(query: string, values: unknown[] = []) => db.prepare(query).get(...values) as T | undefined,
      all: async <T>(query: string, values: unknown[] = []) => db.prepare(query).all(...values) as T[],
    }
    await test(db, new SQLitePoolRepository(sql), () => migrateArcadePool(sql))
  } finally { db.close() }
}

const putBootstrap = (db: Database.Database, record: object, status = 'ready', descriptor: object | null = record) =>
  db.prepare('INSERT INTO pool_bootstrap VALUES (1, ?, ?, ?, ?, NULL, 42)')
    .run(status, JSON.stringify(record), descriptor && JSON.stringify(descriptor), JSON.stringify(journal))

describe('Arcade storage upgrade', () => {
  it.each([
    ['commit-reveal', { name: 'Previous pool' }],
    ['coin-only', { name: 'Coin vault', beacon: { depositFeeBps: 50, withdrawalFeeBps: 75 } }],
  ])('opens a clean Arcade namespace while preserving the previous %s row', async (_label, descriptor) =>
    withStorage(async (db, repo, migrate) => {
      putBootstrap(db, descriptor)
      const rows = db.prepare('SELECT * FROM pool_bootstrap').all()
      await migrate()
      expect(await repo.bootstrap()).toBeUndefined()
      expect(await repo.beginBootstrap(plan)).toBe(true)
      await migrate()
      expect(await repo.bootstrap()).toMatchObject({ status: 'creating', request_json: JSON.stringify(plan) })
      expect(db.prepare('SELECT * FROM pool_bootstrap').all()).toEqual(rows)
    }),
  )

  it('carries forward an existing Arcade descriptor and its active authorized renewal without reviving it after closure', async () =>
    withStorage(async (db, repo, migrate) => {
      const descriptor = { name: plan.name, controlAssetId: `${'01'.repeat(32)}:0`, ...vault }
      putBootstrap(db, plan, 'ready', descriptor)
      const signerSession = { version: 1, revision: 1, nonces: { obligation: { publicNonce: 'recorded-public-nonce' } } }
      const replay = { version: 1, revision: 2, intentId: 'original-intent', events: [{ type: EventType.BatchStarted }, { type: EventType.TreeNonces }] }
      const renew = JSON.stringify({ proof: 'already signed', intentId: replay.intentId })
      const operation = db.prepare("INSERT INTO pool_operations VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, NULL, NULL, 43, 44)")
      operation.run('renew-head', 'renewal', '11'.repeat(32), '22'.repeat(32), 'pending',
        renew, JSON.stringify(signerSession), JSON.stringify(replay))
      operation.run('removed-game', 'transaction', '33'.repeat(32), '44'.repeat(32), 'pending', null, null, null)
      const oldOperations = db.prepare('SELECT * FROM pool_operations').all()
      await migrate()
      expect(await repo.bootstrap()).toMatchObject({ status: 'ready', descriptor_json: JSON.stringify(descriptor), journal_json: JSON.stringify(journal) })
      expect(await repo.activeRenewal()).toMatchObject({ operation_id: 'renew-head', status: 'pending', renewal_journal_json: renew,
        renewal_session_json: JSON.stringify(signerSession), renewal_replay_json: JSON.stringify(replay) })
      expect(await repo.operation('removed-game')).toBeUndefined()
      expect(await repo.abandonMaintenance('renew-head', 'Indexed expiry')).toBe(true)
      await migrate()
      expect(await repo.activeRenewal()).toBeUndefined()
      expect(await repo.operation('renew-head')).toMatchObject({ status: 'rejected' })
      expect(db.prepare('SELECT * FROM pool_operations').all()).toEqual(oldOperations)
    }),
  )

  it('resumes interrupted Arcade setup from the original signed journal', async () =>
    withStorage(async (db, repo, migrate) => {
      putBootstrap(db, plan, 'unknown', null)
      await migrate()
      expect(await repo.bootstrap()).toMatchObject({ status: 'unknown', descriptor_json: null, journal_json: JSON.stringify(journal) })
      expect(await repo.resumeBootstrap()).toBe(true)
      await migrate()
      expect(await repo.bootstrap()).toMatchObject({ status: 'creating', journal_json: JSON.stringify(journal) })
    }),
  )
})

describe('durable Arcade renewal evidence', () => {
  const operationId = 'renewal'
  const proofTxid = '22'.repeat(32)
  const registered: PoolRenewalJournal = {
    version: 1,
    contractScript: '5120' + '33'.repeat(32),
    expectedHead: { txid: '11'.repeat(32), vout: 0 },
    proof: 'original signed proof',
    message: {
      type: 'register',
      onchain_output_indexes: [],
      valid_at: 1,
      expire_at: 120,
      cosigners_public_keys: ['02' + '44'.repeat(32)],
    },
    feeSats: '0',
    intentId: 'original-intent',
    registrationAttempted: true,
    status: 'registered',
    rescue: true,
  }
  const committed = { ...registered, commitmentTxid: '55'.repeat(32) }

  async function saveRegistration(repo: SQLitePoolRepository) {
    expect(await repo.claimRenewal(operationId, registered.expectedHead)).toBe(true)
    await repo.saveRenewalJournal(operationId, registered, proofTxid)
  }

  async function saveCommitment(repo: SQLitePoolRepository) {
    await saveRegistration(repo)
    await repo.saveRenewalJournal(operationId, committed, proofTxid)
  }

  const start = { type: EventType.BatchStarted, id: 'batch' }
  const finalization = { type: EventType.BatchFinalization, id: 'batch', commitmentTx: 'candidate PSBT' }
  const finalized = { type: EventType.BatchFinalized, id: 'batch', commitmentTxid: committed.commitmentTxid }
  const failed = { type: EventType.BatchFailed, id: 'batch', reason: 'Batch outcome unavailable' }
  const replay = (...events: object[]) => ({ version: 1, revision: events.length, intentId: registered.intentId, events })

  it.each([[finalization, failed], [finalization, finalized], [finalized, failed]])(
    'keeps the sponsor claim and replay when an expiry worker races %j followed by %j',
    async (penultimate, terminal) => withStorage(async (_db, repo) => {
      await saveRegistration(repo)
      expect(await repo.saveRenewalReplay(operationId, replay(), null)).toBe(true)
      expect(await repo.saveRenewalReplay(operationId, replay(start), 0)).toBe(true)
      expect(await repo.saveRenewalReplay(operationId, replay(start, penultimate), 1)).toBe(true)
      expect(await repo.saveRenewalReplay(operationId, replay(start, penultimate, terminal), 2)).toBe(true)

      expect(await repo.abandonMaintenance(operationId, 'Stale expiry check')).toBe(false)
      expect(await repo.claimRenewal('replacement', registered.expectedHead)).toBe(false)
      await expect(repo.saveRenewalJournal(operationId, { ...registered, intentId: 'replacement' }, proofTxid)).rejects.toThrow('saved intent')
      await expect(repo.saveRenewalReplay(operationId, replay(start, failed, terminal, finalized), 3)).rejects.toThrow('saved history')
      expect(await repo.activeRenewal()).toMatchObject({
        operation_id: operationId,
        renewal_journal_json: JSON.stringify(registered),
        renewal_replay_json: JSON.stringify(replay(start, penultimate, terminal)),
      })
    }),
  )

  it.each([true, false])('reconciles an older automatic expiry with finalization=%s on restart', async finalized => withStorage(async (db, repo) => {
    await saveRegistration(repo)
    const evidence = JSON.stringify(finalized ? replay(start, finalization, failed) : replay(start, failed))
    db.prepare("UPDATE arcade_renewals SET status='rejected',error=?,renewal_replay_json=? WHERE operation_id=?")
      .run('Saved pool renewal intent lapsed without a batch outcome; a fresh renewal may start', evidence, operationId)
    await repo.restoreInterruptedFinalizations()
    await repo.restoreInterruptedFinalizations()
    expect(await repo.operation(operationId)).toMatchObject({
      status: finalized ? 'unknown' : 'rejected', renewal_replay_json: evidence, renewal_journal_json: JSON.stringify(registered),
    })
    expect(await repo.claimRenewal('replacement', registered.expectedHead)).toBe(!finalized)
  }))

  it('requires the current saved registration at expiry', async () =>
    withStorage(async (_db, repo) => {
      await saveRegistration(repo)
      expect(await repo.abandonMaintenance(operationId, 'older view', { ...registered, intentId: undefined })).toBe(false)
      expect((await repo.activeRenewal())?.operation_id).toBe(operationId)
      expect(await repo.abandonMaintenance(operationId, 'matching view', registered)).toBe(true)
    }),
  )

  it('lets a pre-finalization expiry win and rejects the stale replay append', async () =>
    withStorage(async (_db, repo) => {
      await saveRegistration(repo)
      expect(await repo.saveRenewalReplay(operationId, replay(), null)).toBe(true)
      expect(await repo.saveRenewalReplay(operationId, replay(start), 0)).toBe(true)
      const staleAppend = repo.saveRenewalReplay(operationId, replay(start, finalization), 1)
      expect(await repo.abandonMaintenance(operationId, 'Intent expired before finalization')).toBe(true)
      expect(await staleAppend).toBe(false)
      expect(await repo.claimRenewal('replacement', registered.expectedHead)).toBe(true)
      expect(await repo.operation(operationId)).toMatchObject({
        status: 'rejected',
        renewal_journal_json: JSON.stringify(registered),
        renewal_replay_json: JSON.stringify(replay(start)),
      })
      expect(await repo.activeRenewal()).toMatchObject({ operation_id: 'replacement', renewal_replay_json: null })
    }),
  )

  it('rejects replay data for a different intent or before the intent ID is saved', async () =>
    withStorage(async (_db, repo) => {
      expect(await repo.claimRenewal(operationId, registered.expectedHead)).toBe(true)
      await repo.saveRenewalJournal(operationId, { ...registered, status: 'authorized', intentId: undefined }, proofTxid)
      await expect(repo.saveRenewalReplay(operationId, { ...replay(), intentId: undefined }, null)).rejects.toThrow()
      await expect(repo.saveRenewalReplay(operationId, replay(), null)).rejects.toThrow()
      await repo.saveRenewalJournal(operationId, registered, proofTxid)
      await expect(repo.saveRenewalReplay(operationId, { ...replay(), intentId: 'different' }, null)).rejects.toThrow()
      expect(await repo.activeRenewal()).toMatchObject({ renewal_replay_json: null })
    }),
  )

  it('keeps malformed replay evidence active rather than releasing an ambiguous sponsor claim', async () =>
    withStorage(async (db, repo) => {
      await saveRegistration(repo)
      for (const damaged of [{ ...replay(start), events: ['unknown'] }, { ...replay(start), revision: 2 }, replay({ type: 'unknown' })]) {
        db.prepare('UPDATE arcade_renewals SET renewal_replay_json=? WHERE operation_id=?').run(JSON.stringify(damaged), operationId)
        expect(await repo.abandonMaintenance(operationId, 'Stale expiry check')).toBe(false)
        expect(await repo.activeRenewal()).toMatchObject({ operation_id: operationId })
      }
    }),
  )

  it('releases the claim only after the receipt matches the saved indexed confirmation', async () =>
    withStorage(async (_db, repo) => {
      await saveCommitment(repo)
      const nextHead = { txid: '77'.repeat(32), vout: 0 }
      const receipt: PoolRenewalReceipt = { intentId: registered.intentId!, proofTxid, commitmentTxid: committed.commitmentTxid,
        nextHead, snapshot: {} as PoolRenewalReceipt['snapshot'], feeSats: registered.feeSats }
      expect(await repo.saveRenewalReplay(operationId, replay(), null)).toBe(false)
      expect(await repo.finishRenewal(operationId, receipt)).toBe(false)
      await repo.saveRenewalJournal(operationId, { ...committed, status: 'confirmed', nextHead }, proofTxid)
      expect(await repo.finishRenewal(operationId, { ...receipt, intentId: 'different' })).toBe(false)
      expect(await repo.finishRenewal(operationId, { ...receipt, nextHead: { ...nextHead, vout: 1 } })).toBe(false)
      expect(await repo.finishRenewal(operationId, { ...receipt, commitmentTxid: '88'.repeat(32) })).toBe(false)
      expect(await repo.finishRenewal(operationId, receipt)).toBe(true)
      expect(await repo.activeRenewal()).toBeUndefined()
    }),
  )

  it.each([
    ['missing commitment', { commitmentTxid: undefined }],
    ['changed commitment', { commitmentTxid: '66'.repeat(32) }],
    ['changed signed proof bytes with the same transaction ID', { proof: 'replacement signed proof' }],
  ] as const)('rejects %s and preserves the saved journal', async (_label, change) =>
    withStorage(async (_db, repo) => {
      await saveCommitment(repo)
      await expect(repo.saveRenewalJournal(operationId, { ...committed, ...change }, proofTxid)).rejects.toThrow()
      expect(await repo.activeRenewal()).toMatchObject({
        operation_id: operationId,
        ark_txid: proofTxid,
        renewal_journal_json: JSON.stringify(committed),
      })
    }),
  )

  it('accepts equivalent journal writes after commitment and subsequent indexed confirmation', async () =>
    withStorage(async (_db, repo) => {
      await saveCommitment(repo)
      await repo.saveRenewalJournal(operationId, structuredClone(committed), proofTxid)
      const confirmed: PoolRenewalJournal = {
        ...committed,
        status: 'confirmed',
        nextHead: { txid: '77'.repeat(32), vout: 0 },
      }
      await repo.saveRenewalJournal(operationId, confirmed, proofTxid)
      expect(await repo.activeRenewal()).toMatchObject({
        operation_id: operationId,
        renewal_journal_json: JSON.stringify(confirmed),
      })
    }),
  )

  it('keeps a renewal with a saved commitment active after attempted abandonment', async () =>
    withStorage(async (_db, repo) => {
      await saveCommitment(repo)
      await repo.updateOperation(operationId, 'unknown', 'Waiting for index evidence')
      expect(await repo.abandonMaintenance(operationId, 'Indexed expiry')).toBe(false)
      expect(await repo.activeRenewal()).toMatchObject({
        operation_id: operationId,
        status: 'unknown',
        renewal_journal_json: JSON.stringify(committed),
      })
    }),
  )
})

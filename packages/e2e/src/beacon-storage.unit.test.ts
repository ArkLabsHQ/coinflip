import Database from 'better-sqlite3'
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
      const replay = { version: 1, revision: 2, intentId: 'original-intent', events: [{ type: 'TreeNonces' }] }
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

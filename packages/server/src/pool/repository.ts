import { SettlementEventType as EventType } from '@arkade-os/sdk'
import { poolBatchFinalizationId } from 'arkade-coinflip/dist/pool-batch-replay.js'
import type { PoolGameDescriptor } from 'arkade-coinflip'
import { elasticDescriptors, pairedDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'
import type { PoolBootstrapJournal, PoolRenewalJournal, PoolRenewalReceipt } from 'arkade-coinflip/dist/pool-game-vault.js'
import type { SQLExecutor } from '../db.js'

export const POOL_SCHEMA = `
CREATE TABLE IF NOT EXISTS arcade_bootstrap (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'unknown')),
  request_json TEXT NOT NULL CHECK (json_valid(request_json)),
  descriptor_json TEXT,
  journal_json TEXT CHECK (journal_json IS NULL OR json_valid(journal_json)),
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS arcade_renewals (
  operation_id TEXT PRIMARY KEY,
  head_txid TEXT NOT NULL,
  head_vout INTEGER NOT NULL,
  ark_txid TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('submitting', 'pending', 'unknown', 'confirmed', 'rejected', 'conflict')),
  renewal_journal_json TEXT,
  renewal_session_json TEXT,
  renewal_replay_json TEXT,
  renewal_receipt_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS arcade_active_renewal ON arcade_renewals(head_txid,head_vout)
  WHERE status IN ('submitting','pending','unknown');
CREATE TABLE IF NOT EXISTS arcade_scale_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  desired TEXT NOT NULL CHECK (json_valid(desired))
);
`

export async function migrateArcadePool(db: SQLExecutor): Promise<void> {
  const tables = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('pool_bootstrap','pool_operations')")
  if (!tables.some(table => table.name === 'pool_bootstrap')) return
  const bootstrapColumns = await db.all<{ name: string }>('PRAGMA table_info(pool_bootstrap)')
  if (!bootstrapColumns.some(column => column.name === 'journal_json')) return
  await db.run(`INSERT OR IGNORE INTO arcade_bootstrap
    (id,status,request_json,descriptor_json,journal_json,error,created_at)
    SELECT id,status,request_json,descriptor_json,journal_json,error,created_at
    FROM pool_bootstrap
    WHERE CASE WHEN status='ready' THEN json_extract(descriptor_json,'$.beacon.games')=2
      ELSE json_extract(request_json,'$.beacon.games')=2 AND journal_json IS NOT NULL END`)
  if (!tables.some(table => table.name === 'pool_operations')) return
  const operationColumns = await db.all<{ name: string }>('PRAGMA table_info(pool_operations)')
  const supported = new Set(operationColumns.map(column => column.name))
  if (!supported.has('renewal_journal_json') || !supported.has('operation_kind')) return
  const fields = ['renewal_journal_json', 'renewal_session_json', 'renewal_replay_json', 'renewal_receipt_json']
  const values = fields.map(field => supported.has(field) ? 'old.' + field : 'NULL')
  await db.run(`INSERT OR IGNORE INTO arcade_renewals
    (operation_id,head_txid,head_vout,ark_txid,status,${fields.join(',')},error,created_at,updated_at)
    SELECT old.operation_id,old.head_txid,old.head_vout,old.ark_txid,old.status,
      ${values.join(',')},old.error,old.created_at,old.updated_at
    FROM pool_operations old
    WHERE old.operation_kind='renewal' AND old.status IN ('submitting','pending','unknown')
      AND EXISTS (SELECT 1 FROM pool_bootstrap source JOIN arcade_bootstrap target ON source.id=target.id
        WHERE source.status='ready' AND json_extract(source.descriptor_json,'$.beacon.games')=2
          AND source.descriptor_json=target.descriptor_json)`)
}

export interface PoolBootstrapRow {
  status: 'creating' | 'ready' | 'unknown'
  request_json: string
  descriptor_json: string | null
  journal_json: string | null
  error: string | null
}
export interface PoolOperationRow {
  operation_id: string
  head_txid: string
  head_vout: number
  ark_txid: string
  status: 'submitting' | 'pending' | 'unknown' | 'confirmed' | 'rejected' | 'conflict'
  renewal_journal_json: string | null
  renewal_session_json: string | null
  renewal_replay_json: string | null
  error: string | null
}

export class SQLitePoolRepository {
  constructor(private readonly db: SQLExecutor, private readonly primary?: SQLitePoolRepository,
    private readonly gameIndex?: number) {}

  async readScalePolicy(): Promise<boolean[] | undefined> {
    const row = await this.db.get<{ desired: string }>('SELECT desired FROM arcade_scale_policy WHERE id=1')
    if (!row) return
    const desired = JSON.parse(row.desired)
    if (!Array.isArray(desired) || desired.length !== 4 || desired.some(value => typeof value !== 'boolean')) {
      throw new Error('Invalid saved vault targets')
    }
    return desired
  }

  async saveScalePolicy(desired: boolean[] | undefined): Promise<void> {
    if (desired === undefined) {
      await this.db.run('DELETE FROM arcade_scale_policy WHERE id=1')
      return
    }
    if (desired.length !== 4 || [...desired].some(value => typeof value !== 'boolean')) throw new Error('Invalid vault targets')
    await this.db.run('INSERT OR REPLACE INTO arcade_scale_policy(id,desired) VALUES(1,?)', [JSON.stringify(desired)])
  }

  async bootstrap(): Promise<PoolBootstrapRow | undefined> {
    if (this.primary) {
      // Only the primary owns the bootstrap journal.
      const saved = await this.primary.bootstrap()
      if (saved?.status !== 'ready' || !saved.descriptor_json) return
      const descriptor: PoolGameDescriptor = JSON.parse(saved.descriptor_json)
      const peer = this.gameIndex === undefined ? pairedDescriptors(descriptor)[1]
        : elasticDescriptors(descriptor)[1 + this.gameIndex]
      if (!peer) throw new Error('Unknown vault control')
      return { ...saved, journal_json: null, descriptor_json: JSON.stringify(peer) }
    }
    return this.db.get<PoolBootstrapRow>('SELECT * FROM arcade_bootstrap WHERE id = 1')
  }
  async beginBootstrap(request: unknown): Promise<boolean> {
    return !!await this.db.get(`INSERT OR IGNORE INTO arcade_bootstrap(id,status,request_json,created_at)
      VALUES (1,'creating',?,?) RETURNING id`, [JSON.stringify(request), Date.now()])
  }
  async finishBootstrap(descriptor: PoolGameDescriptor): Promise<void> {
    await this.db.run("UPDATE arcade_bootstrap SET status='ready',descriptor_json=?,error=NULL WHERE id=1 AND status='creating'", [JSON.stringify(descriptor)])
  }
  async failBootstrap(error: string): Promise<void> {
    await this.db.run("UPDATE arcade_bootstrap SET status='unknown',error=? WHERE id=1 AND status='creating'", [error])
  }
  async resumeBootstrap(): Promise<boolean> {
    return !!await this.db.get("UPDATE arcade_bootstrap SET status='creating',error=NULL WHERE id=1 AND status IN ('creating','unknown') AND journal_json IS NOT NULL RETURNING id")
  }
  async saveBootstrapJournal(journal: PoolBootstrapJournal): Promise<void> {
    const saved = (await this.bootstrap())?.journal_json ?? null
    if (saved) {
      const previous = JSON.parse(saved) as PoolBootstrapJournal
      if (previous.version !== journal.version || previous.optionsHash !== journal.optionsHash || previous.complete && !journal.complete) {
        throw new Error('Pool bootstrap journal changed its saved identity')
      }
      for (const name of ['genesis', 'activation'] as const) {
        const before = previous[name], after = journal[name]
        if (before && (!after || before.arkTxid !== after.arkTxid || before.arkTx !== after.arkTx ||
            JSON.stringify(before.checkpointTxs) !== JSON.stringify(after.checkpointTxs) ||
            JSON.stringify(before.inputOutpoints) !== JSON.stringify(after.inputOutpoints) ||
            before.submitted && !after.submitted || before.confirmed && !after.confirmed ||
            before.finalizeCheckpointTxs && JSON.stringify(before.finalizeCheckpointTxs) !== JSON.stringify(after.finalizeCheckpointTxs))) {
          throw new Error('Pool bootstrap journal changed a saved financial intent')
        }
      }
    }
    const result = await this.db.get("UPDATE arcade_bootstrap SET journal_json=? WHERE id=1 AND status IN ('creating','unknown') AND journal_json IS ? RETURNING id", [JSON.stringify(journal), saved])
    if (!result) throw new Error('Pool bootstrap lost its durable journal permission')
  }
  async cancelUnpreparedBootstrap(): Promise<void> {
    await this.db.run("DELETE FROM arcade_bootstrap WHERE id=1 AND status='creating' AND journal_json IS NULL")
  }
  operation(id: string): Promise<PoolOperationRow | undefined> {
    return this.db.get<PoolOperationRow>('SELECT * FROM arcade_renewals WHERE operation_id=?', [id])
  }
  activeRenewal(): Promise<PoolOperationRow | undefined> {
    return this.db.get<PoolOperationRow>("SELECT * FROM arcade_renewals WHERE status IN ('submitting','pending','unknown') ORDER BY created_at LIMIT 1")
  }
  async restoreInterruptedFinalizations(): Promise<void> {
    // Older writers could mark an expired finalization rejected before the
    // index caught up. Preserve its evidence and never override a later owner.
    await this.db.run(`UPDATE arcade_renewals AS old SET status='unknown',updated_at=?
      WHERE status='rejected' AND error=? AND renewal_receipt_json IS NULL
        AND NOT EXISTS (SELECT 1 FROM arcade_renewals AS later WHERE later.status IN ('submitting','pending','unknown')
          OR (later.status='confirmed' AND later.created_at >= old.created_at))
        AND json_valid(renewal_journal_json) AND json_valid(renewal_replay_json)
        AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(old.renewal_replay_json) THEN old.renewal_replay_json END,'$.events') AS event
          WHERE CASE WHEN event.type='object' THEN json_extract(event.value,'$.type') IN (?,?) ELSE 0 END)
        AND rowid=(SELECT rowid FROM arcade_renewals ORDER BY created_at DESC,rowid DESC LIMIT 1)`,
    [Date.now(), 'Saved pool renewal intent lapsed without a batch outcome; a fresh renewal may start',
      EventType.BatchFinalization, EventType.BatchFinalized])
  }
  activeRenewals(): Promise<PoolOperationRow[]> {
    return this.db.all<PoolOperationRow>("SELECT * FROM arcade_renewals WHERE status IN ('submitting','pending','unknown') ORDER BY created_at")
  }
  async claimRenewal(operationId: string, expectedHead: { txid: string; vout: number }): Promise<boolean> {
    const now = Date.now()
    return !!await this.db.get(`INSERT OR IGNORE INTO arcade_renewals
      (operation_id,head_txid,head_vout,ark_txid,status,created_at,updated_at)
      SELECT ?,?,?,'','submitting',?,?
      WHERE NOT EXISTS (SELECT 1 FROM arcade_renewals WHERE status IN ('submitting','pending','unknown'))
      RETURNING operation_id`, [operationId, expectedHead.txid, expectedHead.vout, now, now])
  }
  async saveRenewalJournal(operationId: string, journal: PoolRenewalJournal, proofTxid: string): Promise<void> {
    const row = await this.operation(operationId)
    if (!row || row.head_txid !== journal.expectedHead.txid || row.head_vout !== journal.expectedHead.vout ||
        row.ark_txid && row.ark_txid !== proofTxid) throw new Error('Pool renewal changed its claimed head or exact proof')
    if (row.renewal_journal_json) {
      const previous = JSON.parse(row.renewal_journal_json) as PoolRenewalJournal
      if (JSON.stringify(previous.message) !== JSON.stringify(journal.message) || previous.contractScript !== journal.contractScript ||
          previous.proof !== journal.proof || previous.feeSats !== journal.feeSats || previous.rescue !== journal.rescue ||
          previous.intentId && previous.intentId !== journal.intentId || previous.registrationAttempted && !journal.registrationAttempted ||
          previous.commitmentTxid && previous.commitmentTxid !== journal.commitmentTxid ||
          previous.nextHead && (previous.nextHead.txid !== journal.nextHead?.txid || previous.nextHead.vout !== journal.nextHead?.vout) ||
          previous.status === 'confirmed' && journal.status !== 'confirmed') throw new Error('Pool renewal changed its saved intent')
    }
    if (journal.commitmentTxid && row.renewal_replay_json) {
      const candidate = poolBatchFinalizationId(JSON.parse(row.renewal_replay_json), journal.intentId)
      if (candidate && candidate !== journal.commitmentTxid) throw new Error('Pool commitment differs from its finalization transaction')
    }
    const result = await this.db.get(`UPDATE arcade_renewals SET renewal_journal_json=?,ark_txid=?,updated_at=?
      WHERE operation_id=? AND status IN ('submitting','pending','unknown')
      AND renewal_journal_json IS ? AND renewal_replay_json IS ? RETURNING operation_id`,
    [JSON.stringify(journal), proofTxid, Date.now(), operationId, row.renewal_journal_json, row.renewal_replay_json])
    if (!result) throw new Error('Pool renewal lost its durable journal permission')
  }
  async saveRenewalSession(operationId: string, session: unknown, expectedRevision: number | null): Promise<boolean> {
    const next = session as { version?: unknown; revision?: unknown }
    if (!next || next.version !== 1 || next.revision !== (expectedRevision === null ? 0 : expectedRevision + 1)) throw new Error('Invalid pool renewal session revision')
    const encoded = JSON.stringify(session)
    return !!await this.db.get(`UPDATE arcade_renewals SET renewal_session_json=?,updated_at=? WHERE operation_id=?
      AND status IN ('submitting','pending','unknown')
      AND ((? IS NULL AND renewal_session_json IS NULL) OR (? IS NOT NULL AND json_extract(renewal_session_json,'$.revision')=?))
      AND (renewal_session_json IS NULL OR (json_extract(renewal_session_json,'$.secretKey') IS json_extract(?,'$.secretKey')
        AND json_extract(renewal_session_json,'$.publicKey') IS json_extract(?,'$.publicKey')
        AND (json_extract(renewal_session_json,'$.context.digest') IS NULL OR json_extract(renewal_session_json,'$.context.digest') IS json_extract(?,'$.context.digest'))))
      RETURNING operation_id`, [encoded, Date.now(), operationId, expectedRevision, expectedRevision, expectedRevision, encoded, encoded, encoded])
  }
  async finishRenewal(operationId: string, receipt: PoolRenewalReceipt): Promise<boolean> {
    return !!await this.db.get(`UPDATE arcade_renewals SET status='confirmed',renewal_receipt_json=?,error=NULL,updated_at=?
      WHERE operation_id=? AND ark_txid=? AND status IN ('submitting','pending','unknown')
        AND json_extract(renewal_journal_json,'$.status')='confirmed'
        AND json_extract(renewal_journal_json,'$.intentId') IS ?
        AND json_extract(renewal_journal_json,'$.commitmentTxid')=?
        AND json_extract(renewal_journal_json,'$.nextHead.txid')=?
        AND json_extract(renewal_journal_json,'$.nextHead.vout')=?
        AND json_extract(renewal_journal_json,'$.feeSats')=?
      RETURNING operation_id`, [JSON.stringify(receipt), Date.now(), operationId, receipt.proofTxid, receipt.intentId,
      receipt.commitmentTxid, receipt.nextHead.txid, receipt.nextHead.vout, receipt.feeSats])
  }
  async saveRenewalReplay(operationId: string, replay: unknown, expectedRevision: number | null): Promise<boolean> {
    const next = replay as { version?: unknown; revision?: unknown; intentId?: unknown; events?: unknown[] }
    if (!next || next.version !== 1 || next.revision !== (expectedRevision === null ? 0 : expectedRevision + 1) ||
        typeof next.intentId !== 'string' || !next.intentId || !Array.isArray(next.events) || next.events.length !== next.revision) {
      throw new Error('Invalid pool batch replay revision or intent')
    }
    const row = await this.operation(operationId), saved = row?.renewal_replay_json ?? null
    if (!row?.renewal_journal_json || JSON.parse(row.renewal_journal_json).intentId !== next.intentId) throw new Error('Pool batch replay changed its registered intent')
    if (saved) {
      const previous = JSON.parse(saved) as { events: unknown[]; intentId: string }
      if (previous.intentId !== next.intentId || !Array.isArray(previous.events) ||
          previous.events.some((event, index) => JSON.stringify(event) !== JSON.stringify(next.events![index]))) {
        throw new Error('Pool batch replay discarded its saved history')
      }
    }
    return !!await this.db.get(`UPDATE arcade_renewals SET renewal_replay_json=?,updated_at=? WHERE operation_id=?
      AND status IN ('submitting','pending','unknown') AND renewal_replay_json IS ?
      AND renewal_journal_json IS ?
      AND json_extract(renewal_journal_json,'$.commitmentTxid') IS NULL
      AND json_extract(renewal_journal_json,'$.status') IS NOT 'confirmed'
      AND ((? IS NULL AND renewal_replay_json IS NULL) OR (? IS NOT NULL AND json_extract(renewal_replay_json,'$.revision')=?))
      RETURNING operation_id`, [JSON.stringify(replay), Date.now(), operationId, saved, row.renewal_journal_json,
      expectedRevision, expectedRevision, expectedRevision])
  }
  async rejectUnpreparedRenewal(operationId: string): Promise<boolean> {
    return !!await this.db.get(`UPDATE arcade_renewals SET status='rejected',error='Interrupted before a renewal intent was saved',updated_at=?
      WHERE operation_id=? AND renewal_journal_json IS NULL AND renewal_replay_json IS NULL
        AND status IN ('submitting','pending','unknown') RETURNING operation_id`, [Date.now(), operationId])
  }
  async abandonMaintenance(operationId: string, reason: string, expected?: PoolRenewalJournal): Promise<boolean> {
    const journal = expected ? JSON.stringify(expected) : null
    return !!await this.db.get(`UPDATE arcade_renewals SET status='rejected',error=?,updated_at=?
      WHERE operation_id=? AND status IN ('submitting','pending','unknown')
        AND (? IS NULL OR renewal_journal_json IS ?)
        AND CASE
          WHEN renewal_journal_json IS NOT NULL AND NOT json_valid(renewal_journal_json) THEN 0
          WHEN json_extract(renewal_journal_json,'$.commitmentTxid') IS NOT NULL THEN 0
          WHEN json_extract(renewal_journal_json,'$.status') IS 'confirmed' THEN 0
          WHEN renewal_replay_json IS NULL THEN 1
          WHEN NOT json_valid(renewal_replay_json) THEN 0
          WHEN json_type(renewal_replay_json,'$.events') IS NOT 'array' THEN 0
          WHEN json_extract(renewal_replay_json,'$.version') IS NOT 1 OR json_extract(renewal_replay_json,'$.revision') IS NOT json_array_length(renewal_replay_json,'$.events') THEN 0
          WHEN json_type(renewal_replay_json,'$.intentId') IS NOT 'text'
            OR json_extract(renewal_replay_json,'$.intentId') IS NOT json_extract(renewal_journal_json,'$.intentId') THEN 0
          ELSE NOT EXISTS (
            SELECT 1 FROM json_each(renewal_replay_json,'$.events') AS event
            WHERE CASE
              WHEN event.type!='object' THEN 1
              WHEN json_type(event.value,'$.type') IS NOT 'text' THEN 1
              ELSE json_extract(event.value,'$.type') NOT IN (?,?,?,?,?,?)
            END
          )
        END
      RETURNING operation_id`, [reason, Date.now(), operationId, journal, journal, EventType.BatchStarted, EventType.TreeTx,
      EventType.TreeSigningStarted, EventType.TreeNonces, EventType.TreeSignature, EventType.BatchFailed])
  }
  async updateOperation(id: string, status: 'pending' | 'unknown', error?: string): Promise<void> {
    await this.db.run(`UPDATE arcade_renewals SET status=?,error=?,updated_at=?
      WHERE operation_id=? AND status IN ('submitting','pending','unknown')`, [status, error ?? null, Date.now(), id])
  }
}

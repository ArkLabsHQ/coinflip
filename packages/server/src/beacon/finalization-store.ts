import type { SQLExecutor } from '../db.js'

export type FinalizationScope = 'keeper' | 'wager' | 'liquidity'

export const FINALIZATION_SCOPE_COLUMN = "scope TEXT NOT NULL DEFAULT 'keeper' CHECK (scope IN ('keeper', 'wager', 'liquidity'))"

export const FINALIZATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS beacon_finalizations (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  txid TEXT NOT NULL UNIQUE,
  ark_tx TEXT NOT NULL,
  checkpoints_json TEXT NOT NULL,
  signed_json TEXT,
  ${FINALIZATION_SCOPE_COLUMN}
);
CREATE INDEX IF NOT EXISTS beacon_finalizations_scope_sequence ON beacon_finalizations(scope, sequence);
`

export interface KeeperIntent {
  txid: string
  arkTx: string
  checkpoints: string[]
  signed?: string[]
}

type Row = {
  sequence: number
  txid: string
  ark_tx: string
  checkpoints_json: string
  signed_json: string | null
}

// A mixed batch uses at most eight inputs. Leave room for larger batches
// while bounding the work needed to read a damaged journal.
const MAX_CHECKPOINTS = 32
const MAX_PSBT_LENGTH = 1024 * 1024
const MAX_ARRAY_LENGTH = MAX_CHECKPOINTS * (MAX_PSBT_LENGTH + 3) + 2
const PSBT_CHARACTERS = /^[A-Za-z0-9+/=]+$/

function validPsbt(data: unknown): data is string {
  return typeof data === 'string' && data.length <= MAX_PSBT_LENGTH && PSBT_CHARACTERS.test(data) && data.trim() === data
}

function validCheckpoints(data: unknown): data is string[] {
  return Array.isArray(data) && data.length > 0 && data.length <= MAX_CHECKPOINTS &&
    Array.from(data).every(validPsbt)
}

function intentBindings(intent: KeeperIntent): [string, string, string] {
  if (!intent || typeof intent.txid !== 'string' || intent.txid.length !== 64 || !/^[0-9a-f]{64}$/.test(intent.txid) ||
      !validPsbt(intent.arkTx) || !validCheckpoints(intent.checkpoints)) {
    throw new Error('Invalid keeper transaction journal intent')
  }
  return [intent.txid, intent.arkTx, JSON.stringify(intent.checkpoints)]
}

function encodeSigned(intent: KeeperIntent, signed: string[]): string {
  if (!validCheckpoints(signed) || signed.length !== intent.checkpoints.length) {
    throw new Error('Invalid keeper transaction journal checkpoints')
  }
  return JSON.stringify(signed)
}

function checkpointArray(column: 'checkpoints_json' | 'signed_json') {
  // CASE guards JSON functions when a row was damaged.
  return `CASE WHEN typeof(${column})='text' AND length(${column})<=${MAX_ARRAY_LENGTH}
    AND instr(${column}, char(0))=0 AND json_valid(${column}) THEN
    json_type(${column})='array' AND json_array_length(${column}) BETWEEN 1 AND ${MAX_CHECKPOINTS}
    AND NOT EXISTS (SELECT 1 FROM json_each(${column})
      WHERE type<>'text' OR length(value) NOT BETWEEN 1 AND ${MAX_PSBT_LENGTH} OR value GLOB '*[^A-Za-z0-9+/=]*'
        OR instr(value, char(0))>0)
    ELSE 0 END`
}

export class SQLiteFinalizations {
  constructor(private readonly db: SQLExecutor, private readonly scope: FinalizationScope = 'keeper') {}

  scoped(scope: FinalizationScope): SQLiteFinalizations {
    return scope === this.scope ? this : new SQLiteFinalizations(this.db, scope)
  }

  async owner(txid: string): Promise<FinalizationScope | undefined> {
    const row = await this.db.get<{ scope: FinalizationScope }>('SELECT scope FROM beacon_finalizations WHERE txid=?', [txid])
    return row?.scope
  }

  async horizon(): Promise<number> {
    const saved = await this.db.get<{ sequence: number }>(`SELECT sequence FROM beacon_finalizations
      WHERE scope=? AND sequence<=${Number.MAX_SAFE_INTEGER} ORDER BY sequence DESC LIMIT 1`, [this.scope])
    return saved?.sequence ?? 0
  }

  async prepare(intent: KeeperIntent): Promise<'pending' | 'signed'> {
    const saved = await this.db.get<{ accepted: number }>(`INSERT INTO beacon_finalizations
      (txid, ark_tx, checkpoints_json, scope) VALUES (?, ?, ?, ?)
      ON CONFLICT(txid) DO UPDATE SET txid=excluded.txid
      WHERE scope=excluded.scope AND ark_tx=excluded.ark_tx AND checkpoints_json=excluded.checkpoints_json
      RETURNING signed_json IS NOT NULL AS accepted`, [...intentBindings(intent), this.scope])
    if (!saved) throw new Error('Keeper transaction journal intent changed')
    return saved.accepted ? 'signed' : 'pending'
  }

  async accept(intent: KeeperIntent, signed: string[]): Promise<void> {
    const original = intentBindings(intent)
    const encoded = encodeSigned(intent, signed)
    const saved = await this.db.get(`UPDATE beacon_finalizations SET signed_json=?
      WHERE scope=? AND txid=? AND ark_tx=? AND checkpoints_json=? AND (signed_json IS NULL OR signed_json=?)
      RETURNING sequence`, [encoded, this.scope, ...original, encoded])
    if (!saved) throw new Error('Keeper transaction journal checkpoints changed')
  }

  async remove(intent: KeeperIntent): Promise<void> {
    const original = intentBindings(intent)
    const signed = intent.signed === undefined ? null : encodeSigned(intent, intent.signed)
    await this.db.run(`DELETE FROM beacon_finalizations
      WHERE scope=? AND txid=? AND ark_tx=? AND checkpoints_json=? AND signed_json IS ?`, [this.scope, ...original, signed])
  }

  async page(after: number, limit: number, through = Number.MAX_SAFE_INTEGER): Promise<Array<{ sequence: number; intent: KeeperIntent }>> {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 ||
        !Number.isSafeInteger(through) || through < 0) {
      throw new Error('Invalid keeper transaction journal cursor')
    }
    const rows = await this.db.all<Row>(`SELECT sequence, txid, ark_tx, checkpoints_json, signed_json
      FROM beacon_finalizations WHERE scope=? AND sequence>? AND sequence<=?
        AND typeof(txid)='text' AND length(txid)=64 AND txid NOT GLOB '*[^0-9a-f]*' AND instr(txid, char(0))=0
        AND typeof(ark_tx)='text' AND length(ark_tx) BETWEEN 1 AND ${MAX_PSBT_LENGTH}
        AND ark_tx NOT GLOB '*[^A-Za-z0-9+/=]*' AND instr(ark_tx, char(0))=0
        AND (${checkpointArray('checkpoints_json')})
        AND (CASE WHEN signed_json IS NULL THEN 1 WHEN (${checkpointArray('signed_json')}) THEN
          json_array_length(signed_json)=json_array_length(CASE WHEN json_valid(checkpoints_json) THEN checkpoints_json ELSE '[]' END)
          ELSE 0 END)
      ORDER BY sequence LIMIT ?`, [this.scope, after, through, limit])
    return rows.map(({ sequence, txid, ark_tx: arkTx, checkpoints_json, signed_json }) => ({
      sequence,
      intent: {
        txid,
        arkTx,
        checkpoints: JSON.parse(checkpoints_json) as string[],
        ...(signed_json === null ? {} : { signed: JSON.parse(signed_json) as string[] }),
      },
    }))
  }
}

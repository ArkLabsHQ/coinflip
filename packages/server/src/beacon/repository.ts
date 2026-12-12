import type { FlipReceipt } from 'arkade-coinflip/dist/beacon-vault.js'
import type { QuicknetProofRecord, QuicknetProofStore } from '@arkade-os/spellbook/quicknet'
import type { SQLExecutor } from '../db.js'

export const BEACON_SCHEMA = `
CREATE TABLE IF NOT EXISTS beacon_receipts (
  order_txid TEXT PRIMARY KEY,
  txid TEXT NOT NULL,
  slot INTEGER NOT NULL,
  round INTEGER NOT NULL,
  receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json)),
  UNIQUE (txid, slot)
);
CREATE INDEX IF NOT EXISTS beacon_receipts_recent ON beacon_receipts(round DESC, txid, slot);
CREATE TABLE IF NOT EXISTS beacon_proof (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  version INTEGER NOT NULL,
  chain_hash TEXT NOT NULL,
  round INTEGER NOT NULL,
  signature TEXT NOT NULL
);
`

export class SQLiteBeaconReceipts {
  constructor(private readonly db: SQLExecutor) {}

  readonly proofStore: QuicknetProofStore = {
    load: (round: number): Promise<unknown> => this.db.get(
      'SELECT version, chain_hash AS chainHash, round, signature FROM beacon_proof WHERE slot = 1 AND round = ?',
      [round],
    ),
    save: (proof: QuicknetProofRecord): Promise<void> => this.db.run(
      `INSERT INTO beacon_proof (slot,version,chain_hash,round,signature) VALUES (1,?,?,?,?)
       ON CONFLICT(slot) DO UPDATE SET version=excluded.version, chain_hash=excluded.chain_hash,
         round=excluded.round, signature=excluded.signature
       WHERE excluded.round > beacon_proof.round OR (excluded.round = beacon_proof.round AND
         (excluded.version IS NOT beacon_proof.version OR excluded.chain_hash IS NOT beacon_proof.chain_hash OR
          excluded.signature IS NOT beacon_proof.signature))`,
      [proof.version, proof.chainHash, proof.round, proof.signature],
    ),
  }

  async recent(limit = 30): Promise<FlipReceipt[]> {
    const rows = await this.db.all<{ receipt_json: string }>(
      'SELECT receipt_json FROM beacon_receipts ORDER BY round DESC, txid, slot LIMIT ?', [limit],
    )
    return rows.map(({ receipt_json }) => JSON.parse(receipt_json) as FlipReceipt)
  }

  async receipt(orderTxid: string): Promise<FlipReceipt | undefined> {
    const row = await this.db.get<{ receipt_json: string }>('SELECT receipt_json FROM beacon_receipts WHERE order_txid = ?', [orderTxid])
    return row && JSON.parse(row.receipt_json) as FlipReceipt
  }

  async save(receipts: FlipReceipt[]): Promise<void> {
    if (!receipts.length) return
    await this.db.run(`INSERT OR IGNORE INTO beacon_receipts (order_txid,txid,slot,round,receipt_json)
      SELECT json_extract(value,'$.orderTxid'),json_extract(value,'$.txid'),json_extract(value,'$.slot'),json_extract(value,'$.round'),value
      FROM json_each(?)`, [JSON.stringify(receipts)])
  }
}

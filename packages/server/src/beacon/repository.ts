import type { FlipReceipt } from 'arkade-coinflip/dist/beacon-vault.js'
import type { SQLExecutor } from '../repositories/types.js'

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
`

export class SQLiteBeaconReceipts {
  constructor(private readonly db: SQLExecutor) {}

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

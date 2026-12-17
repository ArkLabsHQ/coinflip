import { BEACON_SETTLEMENT_OUTCOMES, type BeaconSettlementAttempt, type BeaconSettlementOutcome, type FlipReceipt } from 'arkade-coinflip/dist/beacon-vault.js'
import type { BeaconProofRecord } from './proof.js'
import type { AdmissionRecovery } from 'arkade-coinflip/dist/quicknet-check.js'
import type { SQLExecutor } from '../db.js'
import { FINALIZATION_SCHEMA, SQLiteFinalizations } from './finalization-store.js'
import { REJECTION_HISTORY_SCHEMA, readRejections, saveRejection } from './rejection-history.js'

export const RETIREMENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS beacon_redemptions (
  control_asset TEXT PRIMARY KEY,
  journal TEXT NOT NULL CHECK (json_valid(journal))
);
`

export const BEACON_SCHEMA = `
${RETIREMENT_SCHEMA}
${FINALIZATION_SCHEMA}
CREATE TABLE IF NOT EXISTS beacon_operator_check (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  id TEXT NOT NULL,
  address TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (json_valid(stage))
);
CREATE TABLE IF NOT EXISTS beacon_receipts (
  order_txid TEXT PRIMARY KEY,
  txid TEXT NOT NULL,
  slot INTEGER NOT NULL,
  round INTEGER NOT NULL,
  receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json)),
  UNIQUE (txid, slot)
);
CREATE INDEX IF NOT EXISTS beacon_receipts_recent ON beacon_receipts(round DESC, txid, slot);
CREATE TABLE IF NOT EXISTS beacon_admission_holds (
  control_asset TEXT PRIMARY KEY,
  rejected_txid TEXT,
  rejected_round INTEGER,
  rejected_at_ms INTEGER,
  observed_at_ms INTEGER,
  resumed_json TEXT
);
CREATE TABLE IF NOT EXISTS beacon_last_rejection (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  at_ms INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS beacon_record_refusal
AFTER INSERT ON beacon_admission_holds WHEN NEW.observed_at_ms IS NOT NULL
BEGIN
  INSERT INTO beacon_last_rejection (slot, at_ms) VALUES (1, NEW.observed_at_ms)
  ON CONFLICT(slot) DO UPDATE SET at_ms=max(at_ms, excluded.at_ms);
END;
CREATE TABLE IF NOT EXISTS beacon_proof (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  version INTEGER NOT NULL,
  chain_hash TEXT NOT NULL,
  round INTEGER NOT NULL,
  signature TEXT NOT NULL
);
${REJECTION_HISTORY_SCHEMA}
CREATE TABLE IF NOT EXISTS beacon_settlement_attempts (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  txid TEXT NOT NULL,
  vout INTEGER NOT NULL,
  round INTEGER NOT NULL,
  count INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  outcome TEXT NOT NULL
);
`

export type RejectedBatch = Pick<BeaconSettlementAttempt, 'txid' | 'round'>

type SettlementHead = Pick<BeaconSettlementAttempt, 'txid' | 'vout' | 'round'>

export interface SettlementAttempts extends SettlementHead {
  count: number
  firstAt: number
  lastAt: number
  outcome: BeaconSettlementOutcome
}

function validHead(head: SettlementHead): boolean {
  return !!head && typeof head.txid === 'string' && head.txid.length === 64 && /^[0-9a-f]{64}$/.test(head.txid) &&
    Number.isInteger(head.vout) && head.vout >= 0 && head.vout <= 0xffffffff &&
    Number.isInteger(head.round) && head.round > 0 && head.round <= 0xffffffff
}

function validTime(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= 8640000000000
}

function validAttempts(row: SettlementAttempts): boolean {
  return Number.isSafeInteger(row.count) && row.count > 0 &&
    validTime(row.firstAt) && validTime(row.lastAt) && row.firstAt <= row.lastAt &&
    BEACON_SETTLEMENT_OUTCOMES.includes(row.outcome)
}

export class SQLiteBeaconReceipts {
  readonly keeperFinalizations: SQLiteFinalizations

  constructor(private readonly db: SQLExecutor) {
    this.keeperFinalizations = new SQLiteFinalizations(db)
  }

  readonly redemptions = {
    load: async (id: string) => (await this.db.get<{ journal: string }>(
      'SELECT journal FROM beacon_redemptions WHERE control_asset=?', [id]))?.journal,
    save: async (id: string, previous: string | undefined, journal: string) => {
      const saved = previous === undefined
        ? await this.db.get('INSERT OR IGNORE INTO beacon_redemptions VALUES (?,?) RETURNING control_asset', [id, journal])
        : await this.db.get('UPDATE beacon_redemptions SET journal=? WHERE control_asset=? AND journal=? RETURNING control_asset',
          [journal, id, previous])
      if (!saved) throw new Error('Retirement journal changed')
    },
  }

  async hasPendingFinalizations(): Promise<boolean> {
    return !!await this.db.get('SELECT 1 FROM beacon_finalizations LIMIT 1')
  }

  readonly proofStore = {
    load: (round: number): Promise<unknown> => this.db.get(
      'SELECT version, chain_hash AS chainHash, round, signature FROM beacon_proof WHERE slot = 1 AND round = ?',
      [round],
    ),
    save: (proof: BeaconProofRecord): Promise<void> => this.db.run(
      `INSERT INTO beacon_proof (slot,version,chain_hash,round,signature) VALUES (1,?,?,?,?)
       ON CONFLICT(slot) DO UPDATE SET version=excluded.version, chain_hash=excluded.chain_hash,
         round=excluded.round, signature=excluded.signature
       WHERE excluded.chain_hash IS NOT beacon_proof.chain_hash OR excluded.round > beacon_proof.round OR
         (excluded.round = beacon_proof.round AND
         (excluded.version IS NOT beacon_proof.version OR excluded.signature IS NOT beacon_proof.signature))`,
      [proof.version, proof.chainHash, proof.round, proof.signature],
    ),
  }

  async lastRejection(): Promise<number> {
    const row = await this.db.get<{ at_ms: number }>('SELECT at_ms FROM beacon_last_rejection WHERE slot = 1')
    if (row && !validTime(row.at_ms)) throw new Error('Invalid stored operator refusal time')
    return row?.at_ms ?? 0
  }

  recordRejection(at: number): Promise<void> {
    return this.db.run(
      'INSERT INTO beacon_last_rejection VALUES (1, ?) ON CONFLICT(slot) DO UPDATE SET at_ms=max(at_ms,excluded.at_ms)', [at])
  }

  async admissionHold(controlAssetId: string) {
    const row = await this.db.get<{
      txid: string | null; round: number | null; rejectedAt: number | null; observedAt: number | null; resumed: string | null
    }>(`SELECT rejected_txid AS txid, rejected_round AS round, rejected_at_ms AS rejectedAt,
      observed_at_ms AS observedAt, resumed_json AS resumed FROM beacon_admission_holds WHERE control_asset = ?`, [controlAssetId])
    if (!row) return
    const { txid, round, rejectedAt, observedAt, resumed } = row
    if ((rejectedAt !== null && !validTime(rejectedAt)) || (observedAt !== null && !validTime(observedAt))) {
      throw new Error('Invalid stored refusal time')
    }
    let failed: RejectedBatch | undefined
    if (txid !== null || round !== null) {
      if (txid === null || round === null || !validHead({ txid, round, vout: 0 }) || rejectedAt !== null || resumed !== null) {
        throw new Error('Invalid stored rejected batch')
      }
      failed = { txid, round }
    }
    let recovery: AdmissionRecovery | undefined
    if (resumed !== null) {
      const proof = JSON.parse(resumed) as AdmissionRecovery
      const point = typeof proof?.outpoint === 'string' && /^[a-f0-9]{64}:(0|[1-9][0-9]{0,9})$/.exec(proof.outpoint)
      if (!validTime(proof?.rejectedAt) || !validTime(proof.fundedAt) || !validTime(proof.resumedAt) ||
          (rejectedAt !== null && proof.rejectedAt !== rejectedAt) || proof.fundedAt <= proof.rejectedAt ||
          proof.resumedAt < proof.fundedAt || proof.resumedAt - proof.fundedAt > 15 * 60_000 ||
          (proof.drand !== undefined && proof.drand !== 'evmnet') ||
          !point || point[0] !== proof.outpoint || Number(point[1]) > 0xffffffff) {
        throw new Error('Invalid stored admission recovery')
      }
      recovery = { outpoint: proof.outpoint, rejectedAt: proof.rejectedAt, fundedAt: proof.fundedAt, resumedAt: proof.resumedAt,
        ...(proof.drand && { drand: proof.drand }) }
    }
    return { held: !recovery, failed, recovery, rejectedAt: rejectedAt ?? undefined, observedAt: observedAt ?? undefined }
  }

  async admissionHeld(controlAssetId: string): Promise<boolean> {
    return (await this.admissionHold(controlAssetId))?.held ?? false
  }

  async rejectedBatch(controlAssetId: string): Promise<RejectedBatch | undefined> {
    const row = await this.db.get<RejectedBatch>(
      'SELECT rejected_txid AS txid, rejected_round AS round FROM beacon_admission_holds WHERE control_asset = ?', [controlAssetId])
    if (row && validHead({ ...row, vout: 0 })) return row
  }

  async admissionRecovery(controlAssetId: string): Promise<AdmissionRecovery | undefined> {
    const row = await this.db.get<{ resumed_json: string }>(
      'SELECT resumed_json FROM beacon_admission_holds WHERE control_asset = ? AND resumed_json IS NOT NULL', [controlAssetId])
    if (!row) return
    const { outpoint, rejectedAt, fundedAt, resumedAt, drand } = JSON.parse(row.resumed_json) as AdmissionRecovery
    if (drand !== undefined && drand !== 'evmnet') throw new Error('Invalid stored admission recovery')
    return { outpoint, rejectedAt, fundedAt, resumedAt, ...(drand && { drand }) }
  }

  async admissionRejectedAt(controlAssetId: string): Promise<number | undefined> {
    const row = await this.db.get<{ rejected_at_ms: number | null }>(
      'SELECT rejected_at_ms FROM beacon_admission_holds WHERE control_asset = ? AND resumed_json IS NULL AND rejected_txid IS NULL AND rejected_round IS NULL',
      [controlAssetId])
    return row?.rejected_at_ms ?? undefined
  }

  async clearReplayedBatch(controlAssetId: string, batch: RejectedBatch, recoveryOnly: boolean): Promise<boolean> {
    const change = recoveryOnly
      ? 'UPDATE beacon_admission_holds SET rejected_txid = NULL, rejected_round = NULL'
      : 'DELETE FROM beacon_admission_holds'
    return !!await this.db.get(
      `${change} WHERE control_asset = ? AND rejected_txid = ? AND rejected_round = ?
       AND resumed_json IS NULL AND rejected_at_ms IS NULL RETURNING control_asset`,
      [controlAssetId, batch.txid, batch.round])
  }

  async clearReplayedAdmission(controlAssetId: string, rejectedAt: number): Promise<boolean> {
    return !!await this.db.get(
      'DELETE FROM beacon_admission_holds WHERE control_asset = ? AND rejected_at_ms = ? AND rejected_txid IS NULL AND rejected_round IS NULL AND resumed_json IS NULL RETURNING control_asset',
      [controlAssetId, rejectedAt])
  }

  async setAdmissionHeld(controlAssetId: string, held: boolean, failed?: (RejectedBatch & { observedAt?: number }) | { rejectedAt: number }, recovery?: AdmissionRecovery): Promise<void> {
    if (!held && recovery) {
      const updated = await this.db.get(
        'UPDATE beacon_admission_holds SET resumed_json = ? WHERE control_asset = ? AND resumed_json IS NULL AND rejected_txid IS NULL AND rejected_round IS NULL AND (rejected_at_ms IS NULL OR rejected_at_ms = ?) RETURNING control_asset',
        [JSON.stringify(recovery), controlAssetId, recovery.rejectedAt])
      if (!updated) throw new Error('Pool admission hold changed')
      return
    }
    if (!held) return this.db.run('DELETE FROM beacon_admission_holds WHERE control_asset = ?', [controlAssetId])
    const rejection = failed && 'rejectedAt' in failed ? failed.rejectedAt : null
    const batch = failed && 'txid' in failed ? failed : undefined
    if (rejection !== null && !validTime(rejection)) throw new Error('Invalid admission rejection time')
    if (batch && !validHead({ ...batch, vout: 0 })) throw new Error('Invalid rejected batch')
    const observed = batch ? batch.observedAt ?? Date.now() : rejection
    if (observed !== null && !validTime(observed)) throw new Error('Invalid proof observation time')
    await this.db.run(
      'INSERT OR REPLACE INTO beacon_admission_holds (control_asset, rejected_txid, rejected_round, rejected_at_ms, observed_at_ms) VALUES (?,?,?,?,?)',
      [controlAssetId, batch?.txid ?? null, batch?.round ?? null, rejection, observed])
  }

  async recordSettlementAttempt(attempt: BeaconSettlementAttempt, at: number): Promise<void> {
    if (!validHead(attempt) || !validTime(at) || !BEACON_SETTLEMENT_OUTCOMES.includes(attempt.outcome)) {
      throw new Error('Invalid settlement attempt')
    }
    await this.db.run(
      `INSERT INTO beacon_settlement_attempts (slot,txid,vout,round,count,first_at,last_at,outcome)
       VALUES (1,?,?,?,1,?,?,?)
       ON CONFLICT(slot) DO UPDATE SET
         txid=excluded.txid, vout=excluded.vout, round=excluded.round,
         count=CASE WHEN (txid,vout,round)=(excluded.txid,excluded.vout,excluded.round)
           THEN min(count + 1,9007199254740991) ELSE 1 END,
         first_at=CASE WHEN (txid,vout,round)=(excluded.txid,excluded.vout,excluded.round)
           THEN first_at ELSE excluded.first_at END,
         last_at=CASE WHEN (txid,vout,round)=(excluded.txid,excluded.vout,excluded.round)
           THEN max(last_at,excluded.last_at) ELSE excluded.last_at END,
         outcome=excluded.outcome
       WHERE excluded.round > round OR (excluded.round = round AND
         ((txid,vout)=(excluded.txid,excluded.vout) OR excluded.last_at >= last_at))`,
      [attempt.txid, attempt.vout, attempt.round, at, at, attempt.outcome],
    )
    await saveRejection(this.db, attempt, at)
  }

  async rejectionHistory(head: SettlementHead) {
    if (validHead(head)) return readRejections(this.db, head)
  }

  async settlementAttempts(head: SettlementHead): Promise<SettlementAttempts | undefined> {
    if (!validHead(head)) return undefined
    const row = await this.db.get<SettlementAttempts>(
      `SELECT txid,vout,round,count,first_at AS firstAt,last_at AS lastAt,outcome
       FROM beacon_settlement_attempts WHERE slot = 1 AND txid = ? AND vout = ? AND round = ?`,
      [head.txid, head.vout, head.round],
    )
    if (row && row.txid === head.txid && row.vout === head.vout && row.round === head.round && validAttempts(row)) return row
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

import type { BeaconSettlementAttempt } from 'arkade-coinflip/dist/beacon-vault.js'
import type { SQLExecutor } from '../db.js'

// One bounded diagnostic per lane. Never consult this table to authorize a
// spend, release a hold or decide whether a settlement actually happened.
export const REJECTION_HISTORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS beacon_rejection_history (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  txid TEXT NOT NULL, vout INTEGER NOT NULL, round INTEGER NOT NULL,
  count INTEGER NOT NULL, first_start INTEGER NOT NULL,
  changes INTEGER NOT NULL, differences INTEGER NOT NULL,
  start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
  candidate TEXT NOT NULL, position INTEGER NOT NULL,
  ark_hash TEXT NOT NULL, checkpoint_hash TEXT NOT NULL, echo TEXT NOT NULL,
  ray_id TEXT
);
`

type Head = Pick<BeaconSettlementAttempt, 'txid' | 'vout' | 'round'>
type Trace = Required<NonNullable<BeaconSettlementAttempt['rejectedSettlement']>>
export interface RejectionHistory extends Head {
  count: number
  firstStartMs: number
  payloadChanges: number
  echoDifferences: number
  latest: Trace
}

type Row = Omit<RejectionHistory, 'latest'> & {
  startMs: number; endMs: number; candidate: string; position: number
  arkHash: string; checkpointHash: string; echo: 'different' | 'identical'; rayId: unknown
}

function hash(value: string) {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value)
}

function validRayId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 16 && /^[0-9a-f]{16}$/.test(value)
}

function complete(trace: BeaconSettlementAttempt['rejectedSettlement']): trace is Trace {
  const { submission, attemptWindow, failedCheck } = trace ?? {}
  return !!trace && trace.operatorEvidence === 'matched' && trace.emulationContext === 'matched' &&
    hash(trace.candidateTxid) && !!submission && hash(submission.arkPsbtSha256) && hash(submission.checkpointPsbtSha256) &&
    (submission.operatorEcho === 'identical' || submission.operatorEcho === 'different') &&
    !!attemptWindow && Number.isSafeInteger(attemptWindow.startMs) && Number.isSafeInteger(attemptWindow.endMs) &&
    attemptWindow.startMs > 0 && attemptWindow.startMs <= attemptWindow.endMs && attemptWindow.endMs <= 8.64e15 &&
    failedCheck?.input === 0 && failedCheck.script === 1 && failedCheck.opcode === 'OP_CHECKSIGFROMSTACK' &&
    Number.isSafeInteger(failedCheck.position) && failedCheck.position > 0 && failedCheck.position <= 99_999_999
}

const same = '(txid,vout,round)=(excluded.txid,excluded.vout,excluded.round)'

export async function saveRejection(db: SQLExecutor, attempt: BeaconSettlementAttempt, at: number) {
  const trace = attempt.rejectedSettlement
  if (attempt.outcome !== 'unsupported-proof' || !complete(trace) || Math.floor(trace.attemptWindow.endMs / 1000) > at) return
  const { submission, attemptWindow, failedCheck } = trace
  // Only allowlisted scalar values enter SQLite. A repeated observation of
  // the same completed attempt must not increment the counters on restart.
  await db.run(`INSERT INTO beacon_rejection_history
    (slot,txid,vout,round,count,first_start,changes,differences,start_ms,end_ms,candidate,position,ark_hash,checkpoint_hash,echo,ray_id)
    VALUES (1,?,?,?,1,?,0,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(slot) DO UPDATE SET
      txid=excluded.txid, vout=excluded.vout, round=excluded.round,
      count=CASE WHEN ${same} THEN count+1 ELSE 1 END,
      first_start=CASE WHEN ${same} THEN first_start ELSE excluded.first_start END,
      changes=CASE WHEN ${same} THEN changes +
        ((candidate,ark_hash,checkpoint_hash)<>(excluded.candidate,excluded.ark_hash,excluded.checkpoint_hash)) ELSE 0 END,
      differences=CASE WHEN ${same} THEN differences+excluded.differences ELSE excluded.differences END,
      start_ms=excluded.start_ms, end_ms=excluded.end_ms, candidate=excluded.candidate, position=excluded.position,
      ark_hash=excluded.ark_hash, checkpoint_hash=excluded.checkpoint_hash, echo=excluded.echo, ray_id=excluded.ray_id
    WHERE excluded.round > round OR
      (excluded.round = round AND excluded.end_ms > end_ms AND excluded.start_ms >= start_ms)`,
  [attempt.txid, attempt.vout, attempt.round, attemptWindow.startMs, Number(submission.operatorEcho === 'different'),
    attemptWindow.startMs, attemptWindow.endMs, trace.candidateTxid, failedCheck.position,
    submission.arkPsbtSha256, submission.checkpointPsbtSha256, submission.operatorEcho,
    validRayId(submission.rayId) ? submission.rayId : null])
}

export async function readRejections(db: SQLExecutor, head: Head): Promise<RejectionHistory | undefined> {
  const row = await db.get<Row>(`SELECT txid,vout,round,count,first_start AS firstStartMs,
    changes AS payloadChanges,differences AS echoDifferences,start_ms AS startMs,end_ms AS endMs,
    candidate,position,ark_hash AS arkHash,checkpoint_hash AS checkpointHash,echo,ray_id AS rayId
    FROM beacon_rejection_history WHERE slot=1 AND txid=? AND vout=? AND round=?`, [head.txid, head.vout, head.round])
  if (!row || row.txid !== head.txid || row.vout !== head.vout || row.round !== head.round) return
  const { txid, vout, round, count, firstStartMs, payloadChanges, echoDifferences } = row
  const latest: Trace = {
    candidateTxid: row.candidate, operatorEvidence: 'matched', emulationContext: 'matched',
    attemptWindow: { startMs: row.startMs, endMs: row.endMs },
    failedCheck: { input: 0, script: 1, position: row.position, opcode: 'OP_CHECKSIGFROMSTACK' },
    submission: {
      arkPsbtSha256: row.arkHash, checkpointPsbtSha256: row.checkpointHash, operatorEcho: row.echo,
      ...(validRayId(row.rayId) ? { rayId: row.rayId } : {}),
    },
  }
  if (!complete(latest) || !Number.isSafeInteger(count) || count < 1 ||
      !Number.isSafeInteger(firstStartMs) || firstStartMs <= 0 || firstStartMs > row.startMs ||
      !Number.isSafeInteger(payloadChanges) || payloadChanges < 0 || payloadChanges >= count ||
      !Number.isSafeInteger(echoDifferences) || echoDifferences < 0 || echoDifferences > count ||
      (row.echo === 'different' ? echoDifferences === 0 : echoDifferences === count)) return
  return { txid, vout, round, count, firstStartMs, payloadChanges, echoDifferences, latest }
}

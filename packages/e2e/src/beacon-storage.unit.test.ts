import Database from 'better-sqlite3'
import { SettlementEventType as EventType } from '@arkade-os/sdk'
import type { PoolRenewalJournal, PoolRenewalReceipt } from 'arkade-coinflip/dist/pool-game-vault.js'
import { POOL_SCHEMA, SQLitePoolRepository } from 'arkade-coinflip-server/dist/pool/repository.js'

async function withStorage(test: (db: Database.Database, repo: SQLitePoolRepository) => Promise<void>) {
  const db = new Database(':memory:')
  try {
    db.exec(POOL_SCHEMA)
    const sql = {
      run: async (query: string, values: unknown[] = []) => { db.prepare(query).run(...values) },
      get: async <T>(query: string, values: unknown[] = []) => db.prepare(query).get(...values) as T | undefined,
      all: async <T>(query: string, values: unknown[] = []) => db.prepare(query).all(...values) as T[],
    }
    await test(db, new SQLitePoolRepository(sql))
  } finally { db.close() }
}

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

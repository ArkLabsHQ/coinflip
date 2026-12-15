import Database from 'better-sqlite3'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const directory = mkdtempSync(join(tmpdir(), 'arcade-elastic-'))
const lanes = join(directory, 'lanes')
const root = join(lanes, 'lane-elastic')
const marker = join(lanes, 'elastic-provisioned')
const oldDirectory = process.env.DATA_DIR
const oldRequirement = process.env.REQUIRE_EXISTING_WALLET
process.env.DATA_DIR = directory
process.env.REQUIRE_EXISTING_WALLET = '0'
const { canProvisionElastic, claimElasticProvision, openElasticDb, openGameJournals, PrimaryDatabaseMissing } =
  require('arkade-coinflip-server/dist/db.js') as typeof import('arkade-coinflip-server/dist/db.js')
const { SQLiteBeaconReceipts } = require('arkade-coinflip-server/dist/beacon/repository.js') as typeof import('arkade-coinflip-server/dist/beacon/repository.js')

afterEach(() => {
  process.env.REQUIRE_EXISTING_WALLET = '0'
  rmSync(lanes, { recursive: true, force: true })
})

afterAll(() => {
  if (oldDirectory === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = oldDirectory
  if (oldRequirement === undefined) delete process.env.REQUIRE_EXISTING_WALLET
  else process.env.REQUIRE_EXISTING_WALLET = oldRequirement
  rmSync(directory, { recursive: true, force: true })
})

async function provision() {
  claimElasticProvision()
  const bank = openElasticDb(true)
  try {
    await bank.executor.run("INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,'saved','saved')")
  } finally { bank.close() }
}

it('only provisions on explicit first use and never recreates a deleted wallet directory', async () => {
  process.env.REQUIRE_EXISTING_WALLET = '1'
  expect(canProvisionElastic()).toBe(false)
  expect(claimElasticProvision).toThrow()
  expect(openElasticDb).toThrow(PrimaryDatabaseMissing)
  process.env.REQUIRE_EXISTING_WALLET = '0'
  expect(canProvisionElastic()).toBe(true)
  expect(() => openElasticDb(true)).toThrow(PrimaryDatabaseMissing)
  expect(existsSync(lanes)).toBe(false)
  await provision()
  expect(canProvisionElastic()).toBe(false)
  expect(claimElasticProvision).toThrow()
  rmSync(root, { recursive: true })
  expect(existsSync(marker)).toBe(true)
  expect(canProvisionElastic()).toBe(false)
  expect(claimElasticProvision).toThrow()
  expect(() => openElasticDb(true)).toThrow(PrimaryDatabaseMissing)
  expect(existsSync(root)).toBe(false)
})

it('recovers the same wallet and four independent journals even if the outer marker is lost', async () => {
  await provision()
  unlinkSync(marker)
  expect(canProvisionElastic()).toBe(false)
  expect(claimElasticProvision).toThrow()
  process.env.REQUIRE_EXISTING_WALLET = '1'
  const bank = openElasticDb()
  try {
    expect(await bank.executor.get('SELECT public_key_hex FROM house_wallet')).toEqual({ public_key_hex: 'saved' })
    for (let i = 0; i < 4; i++) {
      const journal = openGameJournals(i)
      try {
        await journal.executor.run("INSERT INTO beacon_receipts VALUES('order','settlement',0,1,?)", [JSON.stringify({ i })])
      } finally { journal.close() }
    }
    expect(await bank.executor.all('SELECT * FROM beacon_receipts')).toEqual([])
    for (let i = 0; i < 4; i++) {
      const journal = openGameJournals(i)
      try {
        expect(await journal.executor.get('SELECT receipt_json FROM beacon_receipts')).toEqual({ receipt_json: JSON.stringify({ i }) })
      } finally { journal.close() }
    }
    for (const i of [-1, 0.5, 4, NaN]) expect(() => openGameJournals(i)).toThrow(RangeError)
  } finally { bank.close() }
})

it('refuses to open an existing database without a wallet', () => {
  claimElasticProvision()
  openElasticDb(true).close()
  expect(openElasticDb).toThrow(PrimaryDatabaseMissing)
  expect(() => openElasticDb(true)).toThrow(PrimaryDatabaseMissing)
})

it.each(['coinflip.db', 'game-0.db', 'game-1.db', 'game-2.db', 'game-3.db'])('never recreates missing or empty %s', async name => {
  await provision()
  const file = join(root, name)
  unlinkSync(file)
  expect(openElasticDb).toThrow(PrimaryDatabaseMissing)
  expect(() => openElasticDb(true)).toThrow(PrimaryDatabaseMissing)
  if (name.startsWith('game-')) expect(() => openGameJournals(Number(name[5]))).toThrow(PrimaryDatabaseMissing)
  expect(existsSync(file)).toBe(false)
  writeFileSync(file, '')
  expect(openElasticDb).toThrow(PrimaryDatabaseMissing)
  expect(readFileSync(file)).toHaveLength(0)
})

it('keeps orphaned database sidecars untouched on a partial volume', () => {
  mkdirSync(root, { recursive: true })
  const orphan = join(root, 'coinflip.db-wal')
  writeFileSync(orphan, 'prior wallet data')
  expect(canProvisionElastic()).toBe(false)
  expect(claimElasticProvision).toThrow()
  expect(() => openElasticDb(true)).toThrow(PrimaryDatabaseMissing)
  expect(existsSync(join(root, 'coinflip.db'))).toBe(false)
  expect(readFileSync(orphan, 'utf8')).toBe('prior wallet data')
})

it('does not silently replace a lost finalization table', async () => {
  await provision()
  const game = openGameJournals(2)
  try { await game.executor.run('DROP TABLE beacon_finalizations') } finally { game.close() }
  expect(() => openGameJournals(2)).toThrow('beacon_finalizations')
})

it('persists admission holds and updates rejected batch evidence atomically', async () => {
  await provision()
  const id = 'ab'.repeat(32) + ':0'
  const journal = openGameJournals(0)
  const failed = { txid: 'cc'.repeat(32), round: 99 }
  try {
    const store = new SQLiteBeaconReceipts(journal.executor)
    await store.setAdmissionHeld(id, true)
    expect(await store.admissionHeld(id)).toBe(true)
    expect(await store.rejectedBatch(id)).toBeUndefined()
    await store.setAdmissionHeld(id, true, failed)
    await expect(store.setAdmissionHeld(id, true, { ...failed, round: 0 })).rejects.toThrow('Invalid rejected batch')
  } finally { journal.close() }
  const restarted = openGameJournals(0)
  try {
    const store = new SQLiteBeaconReceipts(restarted.executor)
    expect(await store.admissionHeld(id)).toBe(true)
    expect(await store.rejectedBatch(id)).toEqual(failed)
    expect(await store.rejectedBatch('other')).toBeUndefined()
    const proof = { rejectedAt: 1000, fundedAt: 2000, resumedAt: 3000, outpoint: 'bb'.repeat(32) + ':0' }
    await expect(store.setAdmissionHeld(id, false, undefined, proof)).rejects.toThrow('hold changed')
    expect(await store.rejectedBatch(id)).toEqual(failed)
    expect(await store.admissionRecovery(id)).toBeUndefined()
    expect(await store.clearReplayedAdmission(id, 1000)).toBe(false)
    await store.setAdmissionHeld(id, true, { rejectedAt: 1000 })
    expect(await store.admissionRejectedAt(id)).toBe(1000)
    await store.setAdmissionHeld(id, true, { rejectedAt: 2000 })
    expect(await store.clearReplayedAdmission(id, 1000)).toBe(false)
    await expect(store.setAdmissionHeld(id, false, undefined, proof)).rejects.toThrow('hold changed')
    expect(await store.admissionRejectedAt(id)).toBe(2000)
    expect(await store.clearReplayedAdmission(id, 2000)).toBe(true)
    expect(await store.admissionHeld(id)).toBe(false)
    await store.setAdmissionHeld(id, true)
    await store.setAdmissionHeld(id, false, undefined, proof)
    expect(await store.admissionHeld(id)).toBe(false)
    expect(await store.admissionRecovery(id)).toEqual(proof)
    await store.setAdmissionHeld(id, true)
    expect(await store.admissionRecovery(id)).toBeUndefined()
    expect(await store.rejectedBatch(id)).toBeUndefined()
    expect(await store.admissionHeld(id)).toBe(true)
  } finally { restarted.close() }
})

it('preserves pending and signed finalizations separately from wagers across restarts', async () => {
  await provision()
  const journal = openGameJournals(1)
  const pending = { txid: 'ab'.repeat(32), arkTx: 'YXJr', checkpoints: ['Y2hlY2tB'] }
  const signed = { ...pending, txid: 'cd'.repeat(32), signed: ['c2lnbmVkQQ=='] }
  const wager = { ...pending, txid: 'ef'.repeat(32) }
  try {
    const store = new SQLiteBeaconReceipts(journal.executor).keeperFinalizations
    await store.prepare(pending)
    await store.prepare(signed)
    await store.accept(signed, signed.signed)
    await store.scoped('wager').prepare(wager)
  } finally { journal.close() }
  const reopened = openGameJournals(1)
  try {
    const store = new SQLiteBeaconReceipts(reopened.executor).keeperFinalizations
    await expect(store.horizon()).resolves.toBe(2)
    await expect(store.page(0, 8)).resolves.toEqual([{ sequence: 1, intent: pending }, { sequence: 2, intent: signed }])
    await expect(store.scoped('wager').page(0, 8)).resolves.toEqual([{ sequence: 3, intent: wager }])
  } finally { reopened.close() }
})

it('fails immediately on a locked game while another game keeps writing receipts', async () => {
  await provision()
  const locked = openGameJournals(0), sibling = openGameJournals(1)
  const owner = new Database(join(root, 'game-0.db'), { fileMustExist: true })
  const insert = "INSERT INTO beacon_receipts VALUES('order','settlement',0,1,'{}')"
  try {
    owner.exec('BEGIN IMMEDIATE')
    expect(await locked.executor.get('PRAGMA busy_timeout')).toEqual({ timeout: 0 })
    await expect(locked.executor.run(insert)).rejects.toMatchObject({ code: 'SQLITE_BUSY' })
    await sibling.executor.run(insert)
    expect(await sibling.executor.get('SELECT order_txid FROM beacon_receipts')).toEqual({ order_txid: 'order' })
  } finally {
    owner.close()
    locked.close()
    sibling.close()
  }
})

it('keeps only the latest proof in each game and repairs a corrupt copy of that round', async () => {
  await provision()
  const first = openGameJournals(0)
  const second = openGameJournals(1)
  const store = new SQLiteBeaconReceipts(first.executor).proofStore
  const otherStore = new SQLiteBeaconReceipts(second.executor).proofStore
  const prior = { version: 1 as const, chainHash: 'ab'.repeat(32), round: 100, signature: 'cd'.repeat(48) }
  const current = { ...prior, round: 101, signature: 'ef'.repeat(48) }
  try {
    await Promise.all([store.save(current), store.save(prior), otherStore.save(prior)])
    expect(await store.load(prior.round)).toBeUndefined()
    expect(await store.load(current.round)).toEqual(current)
    expect(await otherStore.load(prior.round)).toEqual(prior)
    expect(await otherStore.load(current.round)).toBeUndefined()

    const changes = () => first.executor.get('SELECT total_changes() AS count')
    const before = await changes()
    await store.save(current)
    expect(await changes()).toEqual(before)
    await first.executor.run("UPDATE beacon_proof SET version = 9, chain_hash = 'corrupt', signature = 'corrupt'")
    expect(await store.load(current.round)).toMatchObject({ version: 9, signature: 'corrupt' })
    await store.save(current)
    expect(await store.load(current.round)).toEqual(current)
  } finally {
    first.close()
    second.close()
  }

  const reopened = openGameJournals(0)
  try {
    const durable = new SQLiteBeaconReceipts(reopened.executor).proofStore
    expect(await durable.load(current.round)).toEqual(current)
    expect(await durable.load(prior.round)).toBeUndefined()
  } finally {
    reopened.close()
  }
})

it('retains only matched rejection digests on the same funded output and counts actual changes', async () => {
  await provision()
  const lane = openGameJournals(0)
  const store = new SQLiteBeaconReceipts(lane.executor)
  const head = { txid: '23'.repeat(32), vout: 0, round: 97 }
  const renewed = { ...head, txid: '24'.repeat(32) }
  const make = (second: number, checkpoint = '45', echo: 'different' | 'identical' = 'identical', rayId?: string) => ({
    ...head, outcome: 'unsupported-proof' as const,
    rejectedSettlement: {
      candidateTxid: '34'.repeat(32), operatorEvidence: 'matched', emulationContext: 'matched',
      failedCheck: { input: 0, script: 1, position: 425, opcode: 'OP_CHECKSIGFROMSTACK' },
      attemptWindow: { startMs: second * 1000 - 20, endMs: second * 1000 },
      submission: {
        arkPsbtSha256: '56'.repeat(32), checkpointPsbtSha256: checkpoint.repeat(32), operatorEcho: echo,
        ...(rayId === undefined ? {} : { rayId }),
      },
    } as const,
  })
  try {
    const rayId = 'c8339078ab295ab4'
    const initial = make(100, '45', 'identical', rayId)
    for (const change of [
      { operatorEvidence: 'mismatch' as const }, { emulationContext: 'mismatch' as const },
      { failedCheck: undefined }, { submission: undefined }, { attemptWindow: { startMs: 1200, endMs: 1100 } },
      { candidateTxid: initial.rejectedSettlement.candidateTxid + '\n' },
    ]) {
      await store.recordSettlementAttempt({ ...initial, rejectedSettlement: { ...initial.rejectedSettlement, ...change } }, 100)
    }
    await store.recordSettlementAttempt({ ...initial, outcome: 'submission-failed' }, 100)
    await store.recordSettlementAttempt(make(101), 100)
    expect(await store.rejectionHistory(head)).toBeUndefined()
    const privateData = { ...initial.rejectedSettlement, raw: 'private operator message',
      submission: { ...initial.rejectedSettlement.submission, psbt: 'private PSBT' } }
    await store.recordSettlementAttempt({ ...initial, rejectedSettlement: privateData }, 100)
    await store.recordSettlementAttempt(make(100, '45', 'identical', 'a'.repeat(16)), 100)
    expect(await store.rejectionHistory(head)).toMatchObject({ count: 1, latest: { submission: { rayId } } })
    await store.recordSettlementAttempt(make(102, '45', 'different', rayId + '-AMS'), 102)
    expect(await store.rejectionHistory(head)).toMatchObject({ count: 2, latest: make(102, '45', 'different').rejectedSettlement })
    expect((await store.rejectionHistory(head))?.latest.submission.rayId).toBeUndefined()
    await store.recordSettlementAttempt(make(101, '77'), 101)
    await store.recordSettlementAttempt(make(103, '67'), 103)
    await store.recordSettlementAttempt({ ...head, outcome: 'proof-unavailable' }, 104)
    expect(await store.rejectionHistory(head)).toEqual({
      ...head, count: 3, firstStartMs: 99980, payloadChanges: 1, echoDifferences: 1,
      latest: make(103, '67').rejectedSettlement,
    })
    expect(JSON.stringify(await lane.executor.all('SELECT * FROM beacon_rejection_history'))).not.toContain('private')
    expect(await store.rejectionHistory(renewed)).toBeUndefined()
    expect(await store.rejectionHistory({ ...head, round: head.round + 1 })).toBeUndefined()
    expect(await store.rejectionHistory({ ...head, vout: 1 })).toBeUndefined()
  } finally { lane.close() }

  const reopened = openGameJournals(0)
  const durable = new SQLiteBeaconReceipts(reopened.executor)
  try {
    expect(await durable.rejectionHistory(head)).toEqual({
      ...head, count: 3, firstStartMs: 99980, payloadChanges: 1, echoDifferences: 1,
      latest: make(103, '67').rejectedSettlement,
    })
    const rayId = 'f'.repeat(16)
    await durable.recordSettlementAttempt({ ...make(105, '45', 'identical', rayId), ...renewed }, 105)
    expect(await durable.rejectionHistory(renewed)).toMatchObject({ latest: { submission: { rayId } } })
    await durable.recordSettlementAttempt({ ...make(106), ...renewed }, 106)
    expect(await reopened.executor.get('SELECT ray_id FROM beacon_rejection_history')).toEqual({ ray_id: null })
    expect((await durable.rejectionHistory(renewed))?.latest.submission.rayId).toBeUndefined()
    await reopened.executor.run('UPDATE beacon_rejection_history SET ray_id=?', [rayId + '\n'])
    expect((await durable.rejectionHistory(renewed))?.latest.submission).toEqual(make(106).rejectedSettlement.submission)
    await durable.recordSettlementAttempt(make(104), 104)
    await durable.recordSettlementAttempt({ ...make(106), round: head.round - 1 }, 106)
    expect(await durable.rejectionHistory(head)).toBeUndefined()
    expect(await durable.rejectionHistory(renewed)).toMatchObject({ count: 2, firstStartMs: 104980, payloadChanges: 0, echoDifferences: 0 })
    expect(await reopened.executor.get('SELECT count(*) AS rows FROM beacon_rejection_history')).toEqual({ rows: 1 })
    await reopened.executor.run("UPDATE beacon_rejection_history SET checkpoint_hash='raw data'")
    expect(await durable.rejectionHistory(renewed)).toBeUndefined()
    await reopened.executor.run('UPDATE beacon_rejection_history SET checkpoint_hash=?, changes=count', ['45'.repeat(32)])
    expect(await durable.rejectionHistory(renewed)).toBeUndefined()
  } finally { reopened.close() }
})

it('keeps settlement attempts on the exact current head across game restarts', async () => {
  await provision()
  const first = openGameJournals(0)
  const second = openGameJournals(1)
  const store = new SQLiteBeaconReceipts(first.executor)
  const otherStore = new SQLiteBeaconReceipts(second.executor)
  const head = { txid: 'ab'.repeat(32), vout: 0, round: 100 }
  const renewed = { ...head, txid: 'cd'.repeat(32) }
  const next = { ...renewed, round: 101 }
  try {
    await Promise.all([
      store.recordSettlementAttempt({ ...head, outcome: 'proof-unavailable' }, 1000),
      store.recordSettlementAttempt({ ...head, outcome: 'submission-failed' }, 1002),
    ])
    await store.recordSettlementAttempt({ ...head, outcome: 'unsupported-proof' }, 1001)
    expect(await store.settlementAttempts(head)).toEqual({
      ...head, count: 3, firstAt: 1000, lastAt: 1002, outcome: 'unsupported-proof',
    })
    expect(await otherStore.settlementAttempts(head)).toBeUndefined()
    expect(await store.settlementAttempts({ ...head, vout: 1 })).toBeUndefined()
    await store.recordSettlementAttempt({ ...renewed, outcome: 'submitted' }, 1002)
    await store.recordSettlementAttempt({ ...head, outcome: 'build-failed' }, 1001)
    expect(await store.settlementAttempts(head)).toBeUndefined()
    expect(await store.settlementAttempts(renewed)).toEqual({
      ...renewed, count: 1, firstAt: 1002, lastAt: 1002, outcome: 'submitted',
    })

    await store.recordSettlementAttempt({ ...next, outcome: 'proof-failed' }, 1003)
    await store.recordSettlementAttempt({ ...renewed, outcome: 'build-failed' }, 1004)
    expect(await store.settlementAttempts(renewed)).toBeUndefined()
    expect(await first.executor.get('SELECT count(*) AS rows FROM beacon_settlement_attempts')).toEqual({ rows: 1 })
  } finally {
    first.close()
    second.close()
  }

  const reopened = openGameJournals(0)
  try {
    const durable = new SQLiteBeaconReceipts(reopened.executor)
    expect(await durable.settlementAttempts(next)).toEqual({
      ...next, count: 1, firstAt: 1003, lastAt: 1003, outcome: 'proof-failed',
    })
    const attempt = { ...next, outcome: 'submitted' as const }
    await expect(durable.recordSettlementAttempt({ ...attempt, txid: next.txid + '\n' }, 1004)).rejects.toThrow('Invalid settlement attempt')
    await expect(durable.recordSettlementAttempt({ ...attempt, vout: -1 }, 1004)).rejects.toThrow('Invalid settlement attempt')
    await expect(durable.recordSettlementAttempt({ ...attempt, round: 0 }, 1004)).rejects.toThrow('Invalid settlement attempt')
    await expect(durable.recordSettlementAttempt(attempt, 1004.5)).rejects.toThrow('Invalid settlement attempt')
    expect(await durable.settlementAttempts({ ...next, txid: 'invalid' })).toBeUndefined()
    await reopened.executor.run("UPDATE beacon_settlement_attempts SET outcome='unclassified'")
    expect(await durable.settlementAttempts(next)).toBeUndefined()
    await reopened.executor.run("UPDATE beacon_settlement_attempts SET outcome='submitted', first_at=last_at+1")
    expect(await durable.settlementAttempts(next)).toBeUndefined()
  } finally {
    reopened.close()
  }
})

import Database from 'better-sqlite3'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const directory = mkdtempSync(join(tmpdir(), 'arcade-lanes-'))
const oldDirectory = process.env.DATA_DIR
const oldRequirement = process.env.REQUIRE_EXISTING_WALLET
process.env.DATA_DIR = directory
process.env.REQUIRE_EXISTING_WALLET = '1'
const { openPrimaryDb, listLaneIds, openLaneDb } = require('arkade-coinflip-server/dist/db.js') as typeof import('arkade-coinflip-server/dist/db.js')
const { SQLiteBeaconReceipts } = require('arkade-coinflip-server/dist/beacon/repository.js') as typeof import('arkade-coinflip-server/dist/beacon/repository.js')

afterAll(() => {
  if (oldDirectory === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = oldDirectory
  if (oldRequirement === undefined) delete process.env.REQUIRE_EXISTING_WALLET
  else process.env.REQUIRE_EXISTING_WALLET = oldRequirement
  rmSync(directory, { recursive: true, force: true })
})

it('preserves independent lane wallet and receipt data across reopen', async () => {
  await expect(openPrimaryDb()).rejects.toMatchObject({
    code: 'SQLITE_CANTOPEN', message: expect.stringContaining('REQUIRE_EXISTING_WALLET=1'),
  })
  expect(existsSync(join(directory, 'coinflip.db'))).toBe(false)
  expect(listLaneIds()).toEqual([])
  const first = openLaneDb('first')
  const second = openLaneDb('second')
  try {
    for (const [lane, id] of [[first, 'first'], [second, 'second']] as const) {
      await lane.executor.run('INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,?,?)', [id, id])
      await lane.executor.run("INSERT INTO beacon_receipts VALUES('order','settlement',0,1,?)", [JSON.stringify({ id })])
    }
    expect(listLaneIds()).toEqual(['first', 'second'])
  } finally {
    first.close()
    second.close()
  }
  const reopened = openLaneDb('second')
  try {
    expect(await reopened.executor.get('SELECT public_key_hex FROM house_wallet')).toEqual({ public_key_hex: 'second' })
    expect(await reopened.executor.get('SELECT receipt_json FROM beacon_receipts')).toEqual({ receipt_json: '{"id":"second"}' })
  } finally {
    reopened.close()
  }
})

it('preserves holds predating batch evidence and persists new evidence atomically', async () => {
  const lane = openLaneDb('hold-upgrade')
  const id = 'ab'.repeat(32) + ':0'
  try {
    await lane.executor.run("INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,'old','old')")
    await lane.executor.run('ALTER TABLE beacon_admission_holds RENAME TO fresh_holds')
    await lane.executor.run('CREATE TABLE beacon_admission_holds (control_asset TEXT PRIMARY KEY)')
    await lane.executor.run('INSERT INTO beacon_admission_holds VALUES (?)', [id])
  } finally { lane.close() }
  const upgraded = openLaneDb('hold-upgrade')
  const failed = { txid: 'cc'.repeat(32), round: 99 }
  try {
    const store = new SQLiteBeaconReceipts(upgraded.executor)
    expect(await store.admissionHeld(id)).toBe(true)
    expect(await store.rejectedBatch(id)).toBeUndefined()
    await store.setAdmissionHeld(id, true, failed)
    await expect(store.setAdmissionHeld(id, true, { ...failed, round: 0 })).rejects.toThrow('Invalid rejected batch')
  } finally { upgraded.close() }
  const restarted = openLaneDb('hold-upgrade')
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

it('preserves both stages of finalization records from before the scope migration', async () => {
  const lane = openLaneDb('finalization-upgrade')
  const pending = { txid: 'ab'.repeat(32), arkTx: 'YXJr', checkpoints: ['Y2hlY2tB'] }
  const signed = { ...pending, txid: 'cd'.repeat(32), signed: ['c2lnbmVkQQ=='] }
  const wager = { ...pending, txid: 'ef'.repeat(32) }
  try {
    await lane.executor.run("INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,'old','old')")
    await lane.executor.run('ALTER TABLE beacon_finalizations RENAME TO fresh_finalizations')
    await lane.executor.run('DROP INDEX beacon_finalizations_scope_sequence')
    await lane.executor.run(`CREATE TABLE beacon_finalizations (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, txid TEXT NOT NULL UNIQUE,
      ark_tx TEXT NOT NULL, checkpoints_json TEXT NOT NULL, signed_json TEXT)`)
    for (const [sequence, row, signedJson] of [[5, pending, null], [12, signed, JSON.stringify(signed.signed)]] as const) {
      await lane.executor.run('INSERT INTO beacon_finalizations VALUES (?, ?, ?, ?, ?)',
        [sequence, row.txid, row.arkTx, JSON.stringify(row.checkpoints), signedJson])
    }
  } finally { lane.close() }

  const upgraded = openLaneDb('finalization-upgrade')
  try {
    const store = new SQLiteBeaconReceipts(upgraded.executor).keeperFinalizations
    await expect(store.horizon()).resolves.toBe(12)
    await expect(store.page(0, 8)).resolves.toEqual([{ sequence: 5, intent: pending }, { sequence: 12, intent: signed }])
    await expect(store.scoped('wager').page(0, 8)).resolves.toEqual([])
    await store.scoped('wager').prepare(wager)
  } finally { upgraded.close() }

  const reopened = openLaneDb('finalization-upgrade')
  try {
    const store = new SQLiteBeaconReceipts(reopened.executor).keeperFinalizations
    await expect(store.page(0, 8)).resolves.toEqual([{ sequence: 5, intent: pending }, { sequence: 12, intent: signed }])
    await expect(store.scoped('wager').page(0, 8)).resolves.toEqual([{ sequence: 13, intent: wager }])
  } finally { reopened.close() }
})

it('will not replace a missing primary wallet or create a missing discovered lane on restart', async () => {
  delete process.env.REQUIRE_EXISTING_WALLET
  try {
    await expect(openPrimaryDb(true)).rejects.toMatchObject({
      code: 'SQLITE_CANTOPEN', message: expect.stringContaining('existing pool data'),
    })
    expect(existsSync(join(directory, 'coinflip.db'))).toBe(false)
    expect(() => openLaneDb('missing', false)).toThrow()
    expect(existsSync(join(directory, 'lanes', 'lane-missing'))).toBe(false)
    const primary = await openPrimaryDb()
    primary.close()
    await expect(openPrimaryDb()).rejects.toThrow('Existing operator wallet required')
  } finally { process.env.REQUIRE_EXISTING_WALLET = '1' }
})

it.each(['-wal', '-shm', '-journal'])('preserves an orphan SQLite %s file on first boot', async suffix => {
  const testDir = mkdtempSync(join(tmpdir(), 'arcade-sidecar-'))
  try {
    process.env.DATA_DIR = testDir
    process.env.REQUIRE_EXISTING_WALLET = '0'
    let reopen!: typeof openPrimaryDb
    jest.isolateModules(() => {
      reopen = (require('arkade-coinflip-server/dist/db.js') as typeof import('arkade-coinflip-server/dist/db.js')).openPrimaryDb
    })
    const orphan = join(testDir, 'coinflip.db' + suffix)
    writeFileSync(orphan, 'prior wallet data')
    await expect(reopen()).rejects.toMatchObject({
      code: 'SQLITE_CANTOPEN', message: expect.stringContaining('SQLite sidecar files remain'),
    })
    expect(existsSync(join(testDir, 'coinflip.db'))).toBe(false)
    expect(readFileSync(orphan, 'utf8')).toBe('prior wallet data')
  } finally {
    process.env.DATA_DIR = directory
    process.env.REQUIRE_EXISTING_WALLET = '1'
    rmSync(testDir, { recursive: true, force: true })
  }
})

it('discovers but refuses an existing lane whose database or wallet is missing', () => {
  mkdirSync(join(directory, 'lanes', 'lane-incomplete'), { recursive: true })
  expect(listLaneIds()).toContain('incomplete')
  expect(() => openLaneDb('incomplete')).toThrow('Existing Arcade lane database required')
  const lane = openLaneDb('uninitialized')
  lane.close()
  expect(() => openLaneDb('uninitialized')).toThrow('Existing Arcade lane wallet required')
  unlinkSync(join(directory, 'lanes', 'lane-uninitialized', 'coinflip.db'))
  expect(() => openLaneDb('uninitialized')).toThrow('Existing Arcade lane database required')
  for (const id of ['primary', '../escape', 'UPPER', 'bad/id', 'newline\n', 'x'.repeat(25)]) {
    expect(() => openLaneDb(id)).toThrow('Invalid Arcade lane ID')
  }
})

it('fails immediately on a locked lane migration while a sibling keeps writing receipts', async () => {
  const locked = openLaneDb('locked')
  const insertWallet = "INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,'saved','saved')"
  const insertReceipt = "INSERT INTO beacon_receipts VALUES(?,?,0,1,?)"
  try {
    await locked.executor.run(insertWallet)
    await locked.executor.run(insertReceipt, ['locked-order', 'locked-settlement', '{"lane":"locked"}'])
    await locked.executor.run('DROP TABLE beacon_proof')
  } finally { locked.close() }

  const sibling = openLaneDb('writable')
  try {
    await sibling.executor.run(insertWallet)
    await sibling.executor.run(insertReceipt, ['old-order', 'old-settlement', '{"lane":"writable"}'])
    expect(await sibling.executor.get('PRAGMA busy_timeout')).toEqual({ timeout: 0 })
    const owner = new Database(join(directory, 'lanes', 'lane-locked', 'coinflip.db'), { fileMustExist: true })
    try {
      owner.exec('BEGIN IMMEDIATE')
      await expect(Promise.resolve().then(() => openLaneDb('locked', false).close()))
        .rejects.toMatchObject({ code: 'SQLITE_BUSY' })
      await sibling.executor.run(insertReceipt, ['new-order', 'new-settlement', '{"lane":"writable"}'])
      expect(await sibling.executor.all('SELECT order_txid FROM beacon_receipts ORDER BY order_txid'))
        .toEqual([{ order_txid: 'new-order' }, { order_txid: 'old-order' }])
    } finally { owner.close() }
  } finally { sibling.close() }

  const reopened = openLaneDb('locked', false)
  try {
    expect(await reopened.executor.get('PRAGMA busy_timeout')).toEqual({ timeout: 0 })
    expect(await reopened.executor.get('SELECT public_key_hex FROM house_wallet')).toEqual({ public_key_hex: 'saved' })
    expect(await reopened.executor.get('SELECT receipt_json FROM beacon_receipts')).toEqual({ receipt_json: '{"lane":"locked"}' })
    expect(await reopened.executor.get('SELECT count(*) AS rows FROM beacon_proof')).toEqual({ rows: 0 })
  } finally { reopened.close() }
})

it('keeps only the latest proof in each lane and repairs a corrupt copy of that round', async () => {
  const first = openLaneDb('proof-first')
  const second = openLaneDb('proof-second')
  const store = new SQLiteBeaconReceipts(first.executor).proofStore
  const otherStore = new SQLiteBeaconReceipts(second.executor).proofStore
  const prior = { version: 1 as const, chainHash: 'ab'.repeat(32), round: 100, signature: 'cd'.repeat(48) }
  const current = { ...prior, round: 101, signature: 'ef'.repeat(48) }
  try {
    await first.executor.run("INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,'first','first')")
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

  const reopened = openLaneDb('proof-first')
  try {
    const durable = new SQLiteBeaconReceipts(reopened.executor).proofStore
    expect(await durable.load(current.round)).toEqual(current)
    expect(await durable.load(prior.round)).toBeUndefined()
  } finally {
    reopened.close()
  }
})

it('retains only matched rejection digests on the same funded output and counts actual changes', async () => {
  const lane = openLaneDb('rejection-trace')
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
    await lane.executor.run("INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,'test','test')")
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
    await lane.executor.run('ALTER TABLE beacon_rejection_history DROP COLUMN ray_id')
  } finally { lane.close() }

  const reopened = openLaneDb('rejection-trace')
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

it('keeps settlement attempts on the exact current head across lane restarts', async () => {
  const first = openLaneDb('attempt-first')
  const second = openLaneDb('attempt-second')
  const store = new SQLiteBeaconReceipts(first.executor)
  const otherStore = new SQLiteBeaconReceipts(second.executor)
  const head = { txid: 'ab'.repeat(32), vout: 0, round: 100 }
  const renewed = { ...head, txid: 'cd'.repeat(32) }
  const next = { ...renewed, round: 101 }
  try {
    await first.executor.run("INSERT INTO house_wallet(id,private_key_hex,public_key_hex) VALUES(1,'first','first')")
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

  const reopened = openLaneDb('attempt-first')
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

import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const directory = mkdtempSync(join(tmpdir(), 'arcade-lanes-'))
const oldDirectory = process.env.DATA_DIR
const oldRequirement = process.env.REQUIRE_EXISTING_WALLET
process.env.DATA_DIR = directory
process.env.REQUIRE_EXISTING_WALLET = '1'
const { closeDb, initDb, listLaneIds, openLaneDb } = require('arkade-coinflip-server/dist/db.js') as typeof import('arkade-coinflip-server/dist/db.js')

afterAll(() => {
  closeDb()
  if (oldDirectory === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = oldDirectory
  if (oldRequirement === undefined) delete process.env.REQUIRE_EXISTING_WALLET
  else process.env.REQUIRE_EXISTING_WALLET = oldRequirement
  rmSync(directory, { recursive: true, force: true })
})

it('preserves independent lane wallet and receipt data across reopen', async () => {
  // Native SQLite errors can originate outside the Jest VM's Error realm.
  await expect(initDb()).rejects.toMatchObject({ code: 'SQLITE_CANTOPEN' })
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

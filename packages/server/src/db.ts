import Database from 'better-sqlite3'
import fs from 'fs'
import path from 'path'
import type { SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'
export type { SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'
import { ARCHIVE_SCHEMA, POOL_SCHEMA } from './pool/repository.js'
import { BEACON_SCHEMA, RETIREMENT_SCHEMA } from './beacon/repository.js'

const LANES_DIR = path.join(process.env.DATA_DIR || './data', 'lanes')
const ELASTIC_DIR = path.join(LANES_DIR, 'lane-elastic')
const MARKER = path.join(LANES_DIR, 'elastic-provisioned')
const BANK = path.join(ELASTIC_DIR, 'coinflip.db')
const GAMES = Array.from({ length: 4 }, (_, i) => path.join(ELASTIC_DIR, 'game-' + i + '.db'))
let claimed = false

export interface PoolStorage {
  executor: SQLExecutor
  close(): void
}

export class PrimaryDatabaseMissing extends Error {
  readonly code = 'SQLITE_CANTOPEN'
}

function stat(filename: string) {
  return fs.lstatSync(filename, { throwIfNoEntry: false })
}

export function canProvisionElastic(): boolean {
  if (process.env.REQUIRE_EXISTING_WALLET === '1') return false
  const parent = stat(LANES_DIR)
  return (!parent || parent.isDirectory()) && !stat(MARKER) && !stat(ELASTIC_DIR)
}

export function claimElasticProvision(): void {
  if (!canProvisionElastic()) throw new Error('Elastic storage already exists or wallet creation is disabled')
  fs.mkdirSync(LANES_DIR, { recursive: true })
  if (!stat(LANES_DIR)?.isDirectory()) throw new Error('Invalid Elastic storage directory')
  // Keep the marker outside the wallet directory so losing that directory cannot trigger a new wallet.
  fs.writeFileSync(MARKER, 'elastic\n', { flag: 'wx' })
  claimed = true
}

function requireDirectory() {
  if (!stat(LANES_DIR)?.isDirectory() || !stat(ELASTIC_DIR)?.isDirectory()) {
    const reason = process.env.REQUIRE_EXISTING_WALLET === '1' ? ' REQUIRE_EXISTING_WALLET=1.' : ''
    throw new PrimaryDatabaseMissing('Elastic database directory is missing or invalid.' + reason + ' Restore the original volume.')
  }
}

function requireDatabase(file: string) {
  const info = stat(file)
  if (!info?.isFile() || !info.size) {
    throw new PrimaryDatabaseMissing('Missing or invalid ' + path.basename(file) + '. Restore the original Elastic wallet and game journals.')
  }
}

export function openElasticDb(allowNew = false): PoolStorage {
  if (allowNew && claimed && process.env.REQUIRE_EXISTING_WALLET !== '1') {
    claimed = false
    if (!stat(LANES_DIR)?.isDirectory() || !stat(MARKER)?.isFile()) throw new PrimaryDatabaseMissing('Elastic provisioning marker missing')
    fs.mkdirSync(ELASTIC_DIR)
    for (const file of GAMES) openDatabase(file, true).close()
    return openDatabase(BANK, true)
  }
  requireDirectory()
  for (const file of [BANK, ...GAMES]) requireDatabase(file)
  return openDatabase(BANK)
}

export function openGameJournals(index: number): PoolStorage {
  if (!Number.isInteger(index) || index < 0 || index >= GAMES.length) throw new RangeError('Invalid Elastic game index')
  requireDirectory()
  requireDatabase(GAMES[index])
  return openDatabase(GAMES[index])
}

function openDatabase(filename: string, fresh = false): PoolStorage {
  const connection = new Database(filename, { fileMustExist: !fresh, timeout: 0 })
  try {
    connection.pragma('journal_mode = WAL')
    connection.pragma('foreign_keys = ON')
    if (fresh) {
      connection.transaction(() => {
        if (filename === BANK) connection.exec(`
          CREATE TABLE house_wallet (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            private_key_hex TEXT NOT NULL,
            public_key_hex TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          )
        `)
        connection.exec(POOL_SCHEMA)
        connection.exec(BEACON_SCHEMA)
      })()
    } else {
      if (filename === BANK && !connection.prepare('SELECT 1 FROM house_wallet WHERE id = 1').get()) {
        throw new PrimaryDatabaseMissing('Existing Elastic wallet required. Restore the original volume.')
      }
      if (filename === BANK) connection.exec(RETIREMENT_SCHEMA + ARCHIVE_SCHEMA)
      // Never replace a missing settlement journal with an empty table on restart.
      connection.prepare('SELECT scope FROM beacon_finalizations LIMIT 0')
      connection.prepare('SELECT receipt_json FROM beacon_receipts LIMIT 0')
      connection.prepare('SELECT renewal_journal_json FROM arcade_renewals LIMIT 0')
    }
    return { executor: executorFor(connection), close: () => { if (connection.open) connection.close() } }
  } catch (error) {
    connection.close()
    throw error
  }
}

function bindParams(params?: unknown[]): unknown[] {
  if (!params) return []
  return params.map((p) =>
    p instanceof Uint8Array && !Buffer.isBuffer(p) ? Buffer.from(p) : p,
  )
}

function executorFor(connection: Database.Database): SQLExecutor {
  return {
    run: async (sql: string, params?: unknown[]): Promise<void> => {
      connection.prepare(sql).run(...bindParams(params))
    },
    get: async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined> => {
      return connection.prepare(sql).get(...bindParams(params)) as T | undefined
    },
    all: async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> => {
      return connection.prepare(sql).all(...bindParams(params)) as T[]
    },
  }
}

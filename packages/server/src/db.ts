import Database from 'better-sqlite3'
import fs from 'fs'
import path from 'path'
import type { SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'
export type { SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'
import { migrateArcadePool, POOL_SCHEMA } from './pool/repository.js'
import { BEACON_SCHEMA } from './beacon/repository.js'

const DATA_DIR = process.env.DATA_DIR || './data'
const DB_PATH = path.join(DATA_DIR, 'coinflip.db')
const LANES_DIR = path.join(DATA_DIR, 'lanes')
const LANE_PREFIX = 'lane-'

export interface PoolStorage {
  executor: SQLExecutor
  close(): void
}

export async function openPrimaryDb(previousPools = false): Promise<PoolStorage> {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  const info = fs.lstatSync(DB_PATH, { throwIfNoEntry: false })
  if (info && (!info.isFile() || !info.size)) throw new Error('Existing operator database required')
  const existing = !!info || previousPools || process.env.REQUIRE_EXISTING_WALLET === '1'
  const storage = openDatabase(DB_PATH, existing, 'Existing operator wallet required. Check the data volume before starting.')
  try {
    await migrateArcadePool(storage.executor)
    return storage
  } catch (error) {
    storage.close()
    throw error
  }
}

function initializeSchema(connection: Database.Database): void {
  connection.pragma('journal_mode = WAL')
  connection.pragma('foreign_keys = ON')
  connection.exec(`
    CREATE TABLE IF NOT EXISTS house_wallet (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      private_key_hex TEXT NOT NULL,
      public_key_hex TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)

  connection.exec(POOL_SCHEMA)
  connection.exec(BEACON_SCHEMA)
  const columns = connection.pragma('table_info(beacon_admission_holds)') as { name: string }[]
  if (!columns.some(column => column.name === 'rejected_at_ms')) {
    connection.exec('ALTER TABLE beacon_admission_holds ADD COLUMN rejected_at_ms INTEGER')
  }
  if (!columns.some(column => column.name === 'resumed_json')) {
    connection.exec('ALTER TABLE beacon_admission_holds ADD COLUMN resumed_json TEXT')
  }
  if (!columns.some(column => column.name === 'rejected_txid')) {
    connection.transaction(() => {
      connection.exec('ALTER TABLE beacon_admission_holds ADD COLUMN rejected_txid TEXT')
      connection.exec('ALTER TABLE beacon_admission_holds ADD COLUMN rejected_round INTEGER')
    })()
  }
}

export function isLaneId(id: string): boolean {
  return id !== 'primary' && /^[a-z][a-z0-9-]{0,23}$/.exec(id)?.[0] === id
}

function assertDirectory(directory: string): void {
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('Arcade lane path must be a directory')
}

export function listLaneIds(): string[] {
  if (!fs.lstatSync(LANES_DIR, { throwIfNoEntry: false })) return []
  assertDirectory(LANES_DIR)
  return fs.readdirSync(LANES_DIR)
    .filter(name => name.startsWith(LANE_PREFIX))
    .map(name => name.slice(LANE_PREFIX.length))
    .filter(isLaneId)
    .sort()
}

export function openLaneDb(id: string, allowNew = true): PoolStorage {
  if (!isLaneId(id)) throw new Error('Invalid Arcade lane ID')
  fs.mkdirSync(LANES_DIR, { recursive: true })
  assertDirectory(LANES_DIR)
  const directory = path.join(LANES_DIR, LANE_PREFIX + id)
  const fresh = allowNew && fs.mkdirSync(directory, { recursive: true }) !== undefined
  assertDirectory(directory)
  const filename = path.join(directory, 'coinflip.db')
  if (!fresh) {
    const info = fs.lstatSync(filename, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size === 0) throw new Error('Existing Arcade lane database required for ' + id)
  }
  return openDatabase(filename, !fresh, 'Existing Arcade lane wallet required for ' + id)
}

function openDatabase(filename: string, existing: boolean, missingWallet: string): PoolStorage {
  const connection = new Database(filename, { fileMustExist: existing })
  try {
    if (existing && !connection.prepare('SELECT 1 FROM house_wallet WHERE id = 1').get()) {
      throw new Error(missingWallet)
    }
    initializeSchema(connection)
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

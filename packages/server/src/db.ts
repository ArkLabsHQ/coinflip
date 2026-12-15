import Database from 'better-sqlite3'
import fs from 'fs'
import path from 'path'
import type { SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'
export type { SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'
import { migrateArcadePool, POOL_SCHEMA } from './pool/repository.js'
import { BEACON_SCHEMA } from './beacon/repository.js'
import { FINALIZATION_SCOPE_COLUMN } from './beacon/finalization-store.js'

const DATA_DIR = process.env.DATA_DIR || './data'
const DB_PATH = path.join(DATA_DIR, 'coinflip.db')
const LANES_DIR = path.join(DATA_DIR, 'lanes')
const LANE_PREFIX = 'lane-'

export interface PoolStorage {
  executor: SQLExecutor
  close(): void
}

// Archive queries cannot create a database, migrate it or initialize its wallet.
export function archivedPool(lifetime: AbortSignal, id: 'primary' | 'north' | 'direct' | 'paired',
  journal: 'coinflip' | 'peer' | 'replacement' | 'replacement-peer' = 'coinflip'): Pick<SQLExecutor, 'get'> {
  const filename = id === 'primary' ? DB_PATH : path.join(LANES_DIR, LANE_PREFIX + id, journal + '.db')
  let archive: Database.Database | undefined
  lifetime.addEventListener('abort', () => archive?.close(), { once: true })
  return {
    async get<T>(sql: string, params?: unknown[]) {
      lifetime.throwIfAborted()
      if (!archive) {
        if (!fs.lstatSync(filename).isFile()) throw new Error('Pool archive unavailable')
        archive = new Database(filename, { readonly: true, fileMustExist: true, timeout: 0 })
      }
      return archive.prepare(sql).get(...bindParams(params)) as T | undefined
    },
  }
}

export class PrimaryDatabaseMissing extends Error {
  readonly code = 'SQLITE_CANTOPEN'
}

export async function openPrimaryDb(previousPools = false): Promise<PoolStorage> {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  const info = fs.lstatSync(DB_PATH, { throwIfNoEntry: false })
  if (info && (!info.isFile() || !info.size)) throw new Error('Existing operator database required')
  if (!info) {
    if (['-wal', '-shm', '-journal'].some(suffix => fs.lstatSync(DB_PATH + suffix, { throwIfNoEntry: false }))) {
      throw new PrimaryDatabaseMissing('coinflip.db is missing but SQLite sidecar files remain. Restore the original database from backup or use a separate empty volume.')
    }
    if (previousPools) {
      throw new PrimaryDatabaseMissing('coinflip.db is required because existing pool data may be present. Check the volume and restore the original primary database.')
    }
    if (process.env.REQUIRE_EXISTING_WALLET === '1') {
      throw new PrimaryDatabaseMissing('coinflip.db is missing and REQUIRE_EXISTING_WALLET=1. Restore the data volume. For an intentional fresh setup, use an empty volume with REQUIRE_EXISTING_WALLET=0 for the first boot.')
    }
  }
  const storage = openDatabase(DB_PATH, !!info, 'Existing operator wallet required. Check the data volume before starting.')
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
  const columns = connection.pragma('table_info(beacon_admission_holds)') as { name: string }[]
  connection.transaction(() => {
    if (columns.length) {
      const fields = { rejected_at_ms: 'INTEGER', resumed_json: 'TEXT', rejected_txid: 'TEXT', rejected_round: 'INTEGER', observed_at_ms: 'INTEGER' }
      for (const [name, type] of Object.entries(fields)) {
        if (!columns.some(column => column.name === name)) connection.exec(`ALTER TABLE beacon_admission_holds ADD COLUMN ${name} ${type}`)
      }
    }
    const finalizationColumns = connection.pragma('table_info(beacon_finalizations)') as { name: string }[]
    if (finalizationColumns.length && !finalizationColumns.some(column => column.name === 'scope')) {
      connection.exec(`ALTER TABLE beacon_finalizations ADD COLUMN ${FINALIZATION_SCOPE_COLUMN}`)
    }
    const rejectionColumns = connection.pragma('table_info(beacon_rejection_history)') as { name: string }[]
    if (rejectionColumns.length && !rejectionColumns.some(column => column.name === 'ray_id')) {
      connection.exec('ALTER TABLE beacon_rejection_history ADD COLUMN ray_id TEXT')
    }
    connection.exec(BEACON_SCHEMA)
  })()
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

// Outside lane-elastic so a missing directory cannot silently start a new wallet.
const ELASTIC_MARKER = path.join(LANES_DIR, 'elastic-provisioned')
export function canProvisionElastic(): boolean {
  return !fs.lstatSync(ELASTIC_MARKER, { throwIfNoEntry: false }) &&
    !fs.lstatSync(path.join(LANES_DIR, LANE_PREFIX + 'elastic'), { throwIfNoEntry: false })
}

export function claimElasticProvision(): void {
  fs.mkdirSync(LANES_DIR, { recursive: true })
  assertDirectory(LANES_DIR)
  if (!canProvisionElastic()) throw new Error('Elastic storage already exists')
  fs.writeFileSync(ELASTIC_MARKER, 'elastic\n', { flag: 'wx' })
}

// Each control has its own finalization, receipt and renewal journals, but
// shares the operator identity of its pool.
export function openPeerJournals(name: 'peer' | 'replacement' | 'replacement-peer' = 'peer'): PoolStorage {
  return openJournals('paired', name, name !== 'peer')
}

export function openGameJournals(index: number): PoolStorage {
  if (!Number.isInteger(index) || index < 0 || index > 3) throw new RangeError('Invalid Elastic game index')
  return openJournals('elastic', 'game-' + index)
}

function openJournals(id: string, name: string, required = false): PoolStorage {
  const directory = path.join(LANES_DIR, LANE_PREFIX + id)
  assertDirectory(directory)
  const file = path.join(directory, name + '.db')
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if ((required && !info?.size) || (info && !info.isFile())) throw new Error('Missing or invalid vault journal file')
  return openDatabase(file, !!info, undefined)
}

function openDatabase(filename: string, existing: boolean, missingWallet: string | undefined): PoolStorage {
  // A contended lane retries independently. Never block every keeper on SQLite's synchronous busy wait.
  const connection = new Database(filename, { fileMustExist: existing, timeout: 0 })
  try {
    if (existing && missingWallet && !connection.prepare('SELECT 1 FROM house_wallet WHERE id = 1').get()) {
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

import Database from 'better-sqlite3'
import fs from 'fs'
import path from 'path'
import type { SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'
export type { SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'
import { migrateArcadePool, POOL_SCHEMA } from './pool/repository.js'
import { BEACON_SCHEMA } from './beacon/repository.js'

const DATA_DIR = process.env.DATA_DIR || './data'
const DB_PATH = path.join(DATA_DIR, 'coinflip.db')

let db: Database.Database

export async function initDb(): Promise<void> {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }

  const requireExisting = process.env.REQUIRE_EXISTING_WALLET === '1'
  db = new Database(DB_PATH, { fileMustExist: requireExisting })
  if (requireExisting && !db.prepare('SELECT 1 FROM house_wallet WHERE id = 1').get()) {
    throw new Error('Existing operator wallet required. Check the data volume before starting.')
  }
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')

  db.exec(`
    CREATE TABLE IF NOT EXISTS house_wallet (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      private_key_hex TEXT NOT NULL,
      public_key_hex TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)

  db.exec(POOL_SCHEMA)
  db.exec(BEACON_SCHEMA)
  await migrateArcadePool(getSqlExecutor())
}

function bindParams(params?: unknown[]): unknown[] {
  if (!params) return []
  return params.map((p) =>
    p instanceof Uint8Array && !Buffer.isBuffer(p) ? Buffer.from(p) : p,
  )
}

export function closeDb(): void {
  if (db && db.open) db.close()
}

export function getSqlExecutor(): SQLExecutor {
  return {
    run: async (sql: string, params?: unknown[]): Promise<void> => {
      db.prepare(sql).run(...bindParams(params))
    },
    get: async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined> => {
      return db.prepare(sql).get(...bindParams(params)) as T | undefined
    },
    all: async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> => {
      return db.prepare(sql).all(...bindParams(params)) as T[]
    },
  }
}

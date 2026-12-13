import Database from 'better-sqlite3'
import { BEACON_SCHEMA, SQLiteBeaconReceipts } from 'arkade-coinflip-server'

export function sqlite(db: Database.Database) {
  return {
    run: async (query: string, values: unknown[] = []) => { db.prepare(query).run(...values) },
    get: async <T>(query: string, values: unknown[] = []) => db.prepare(query).get(...values) as T | undefined,
    all: async <T>(query: string, values: unknown[] = []) => db.prepare(query).all(...values) as T[],
  }
}

export function finalizations(db: Database.Database) {
  db.exec(BEACON_SCHEMA)
  return new SQLiteBeaconReceipts(sqlite(db)).keeperFinalizations
}

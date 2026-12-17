import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { openSqliteDatabase, type SqliteDatabase } from '../../storage/sqlite-driver'
import { migrateImportTables } from '../contract'

/**
 * Opens the shared database the way `SqliteSceneStore` does (WAL, a busy timeout, foreign keys)
 * and adds the import tables. The busy timeout is set first so that several processes opening a
 * fresh file at once wait for each other's switch to WAL instead of failing.
 */
export async function openImportDatabase(databasePath: string): Promise<SqliteDatabase> {
  mkdirSync(dirname(databasePath), { recursive: true })
  const db = await openSqliteDatabase(databasePath)
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  immediate(db, () => migrateImportTables(db))
  return db
}

/**
 * Runs `fn` inside `BEGIN IMMEDIATE … COMMIT`. `fn` must be synchronous: a transaction is never
 * held across an await, so no conversion, copy or network wait can happen while it is open.
 */
export function immediate<T>(db: SqliteDatabase, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    if (result && typeof (result as { then?: unknown }).then === 'function')
      throw new Error('immediate(): the transaction body must be synchronous')
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The original failure matters more than a failed rollback.
    }
    throw error
  }
}

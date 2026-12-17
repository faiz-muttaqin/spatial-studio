/**
 * Runs `fn` inside `BEGIN IMMEDIATE … COMMIT`. `fn` must be synchronous: a transaction is never
 * held across an await, so no conversion, copy or network wait can happen while it is open.
 * The database itself is opened with the contract's `openImportDatabase`.
 */
import type { SqliteDatabase } from '../../storage/sqlite-driver'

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

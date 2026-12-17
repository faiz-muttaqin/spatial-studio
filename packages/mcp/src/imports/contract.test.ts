import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqliteDatabase, type SqliteDatabase } from '../storage/sqlite-driver'
import {
  IMPORT_LIMITS,
  importsRoot,
  JOB_STATE_OWNER,
  JOB_STATES,
  JOB_TRANSITIONS,
  jobDir,
  migrateImportTables,
  sourcePath,
  stagingPath,
  transitionJob,
} from './contract'

let dir = ''
let db: SqliteDatabase | null = null
afterEach(() => {
  db?.close()
  db = null
  if (dir) rmSync(dir, { recursive: true, force: true })
})

async function fresh() {
  dir = mkdtempSync(join(tmpdir(), 'imports-contract-'))
  db = await openSqliteDatabase(join(dir, 'pascal.db'))
  db.exec('PRAGMA foreign_keys = ON')
  migrateImportTables(db)
  return db
}

const insertJob = (d: SqliteDatabase, id: string, state = 'uploading') =>
  d
    .query(
      `INSERT INTO import_jobs (id, state, principal, profile, created_at, updated_at)
       VALUES (?, ?, 'admin', 'balanced', 1, 1)`,
    )
    .run(id, state)

describe('import tables', () => {
  test('migrate twice is a no-op and records the schema version', async () => {
    const d = await fresh()
    migrateImportTables(d)
    expect(d.query(`SELECT value FROM import_meta WHERE key = 'schema_version'`).get()).toEqual({
      value: '1',
    })
  })

  test('states and roles outside the contract are refused by the database', async () => {
    const d = await fresh()
    expect(() => insertJob(d, 'aaaaaaaaaaaaaaaa', 'converting')).toThrow()
    insertJob(d, 'aaaaaaaaaaaaaaaa')
    expect(() =>
      d
        .query(
          `INSERT INTO import_files (id, job_id, role, state, created_at, updated_at)
           VALUES ('bbbbbbbbbbbbbbbb', 'aaaaaaaaaaaaaaaa', 'script', 'present', 1, 1)`,
        )
        .run(),
    ).toThrow()
  })

  test('deleting a job removes its files and upload sessions', async () => {
    const d = await fresh()
    insertJob(d, 'aaaaaaaaaaaaaaaa')
    d.query(
      `INSERT INTO import_files (id, job_id, role, manifest_path, state, created_at, updated_at)
       VALUES ('bbbbbbbbbbbbbbbb', 'aaaaaaaaaaaaaaaa', 'source', 'model.blend', 'staging', 1, 1)`,
    ).run()
    d.query(
      `INSERT INTO import_upload_sessions
         (id, job_id, file_id, token_sha256, state, max_bytes, expires_at, created_at, updated_at)
       VALUES ('cccccccccccccccc', 'aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 'h', 'open', 1, 1, 1, 1)`,
    ).run()
    d.query(`DELETE FROM import_jobs WHERE id = 'aaaaaaaaaaaaaaaa'`).run()
    expect(d.query('SELECT count(*) AS n FROM import_files').get()).toEqual({ n: 0 })
    expect(d.query('SELECT count(*) AS n FROM import_upload_sessions').get()).toEqual({ n: 0 })
  })
})

describe('job state machine', () => {
  test('every state has a move list and an owner; terminal states have no moves', () => {
    for (const s of JOB_STATES) {
      expect(JOB_TRANSITIONS[s]).toBeDefined()
      expect(JOB_STATE_OWNER[s]).toBeDefined()
      for (const to of JOB_TRANSITIONS[s]) expect(JOB_STATES).toContain(to)
    }
    for (const s of ['published', 'cancelled', 'expired'] as const)
      expect(JOB_TRANSITIONS[s]).toEqual([])
  })

  test('the reconciler can fail queued and review-ready jobs, and expire a dead validation', () => {
    expect(JOB_TRANSITIONS.queued).toContain('failed')
    expect(JOB_TRANSITIONS.review_ready).toContain('failed')
    expect(JOB_TRANSITIONS.validating).toContain('expired')
  })

  test('a guarded move succeeds once; the second writer sees false', async () => {
    const d = await fresh()
    insertJob(d, 'aaaaaaaaaaaaaaaa')
    expect(transitionJob(d, 'aaaaaaaaaaaaaaaa', 'uploading', 'validating', 2)).toBe(true)
    expect(transitionJob(d, 'aaaaaaaaaaaaaaaa', 'uploading', 'validating', 3)).toBe(false)
    expect(d.query(`SELECT state, version, updated_at FROM import_jobs`).get()).toEqual({
      state: 'validating',
      version: 2,
      updated_at: 2,
    })
  })

  test('an illegal move throws instead of writing', async () => {
    const d = await fresh()
    insertJob(d, 'aaaaaaaaaaaaaaaa')
    expect(() => transitionJob(d, 'aaaaaaaaaaaaaaaa', 'uploading', 'published')).toThrow()
    expect(d.query(`SELECT state FROM import_jobs`).get()).toEqual({ state: 'uploading' })
  })
})

describe('managed layout', () => {
  test('paths sit beside the database and use server ids only', () => {
    const root = importsRoot('/data/pascal.db')
    expect(root).toBe('/data/pascal.db.imports')
    expect(stagingPath(root, 'aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb')).toBe(
      '/data/pascal.db.imports/aaaaaaaaaaaaaaaa/staging/bbbbbbbbbbbbbbbb.part',
    )
    expect(sourcePath(root, 'aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb')).toBe(
      '/data/pascal.db.imports/aaaaaaaaaaaaaaaa/source/bbbbbbbbbbbbbbbb',
    )
    for (const bad of ['../etc', 'a/b', 'AAAAAAAAAAAAAAAA', '', `${'x'.repeat(16)}/..`])
      expect(() => jobDir(root, bad)).toThrow()
  })

  test('byte limits stay at the production limit until the benchmark justifies more', () => {
    expect(IMPORT_LIMITS.maxFileBytes).toBe(16 * 1024 * 1024)
    expect(IMPORT_LIMITS.maxJobBytes).toBe(16 * 1024 * 1024)
  })
})

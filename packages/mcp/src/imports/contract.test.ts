import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqliteDatabase, type SqliteDatabase } from '../storage/sqlite-driver'
import {
  attemptInputPath,
  IMPORT_LIMITS,
  importsRoot,
  JOB_STATE_OWNER,
  JOB_STATES,
  JOB_TRANSITIONS,
  jobDir,
  manifestRoleOf,
  migrateImportTables,
  openImportDatabase,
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

describe('review of PR #41', () => {
  const insertFile = (
    d: SqliteDatabase,
    id: string,
    role: string,
    path: string,
    attempt?: string,
  ) =>
    d
      .query(
        `INSERT INTO import_files (id, job_id, attempt_id, role, manifest_path, state, created_at, updated_at)
         VALUES (?, 'aaaaaaaaaaaaaaaa', ?, ?, ?, 'present', 1, 1)`,
      )
      .run(id, attempt ?? null, role, path)
  const insertAttempt = (d: SqliteDatabase, id: string, n: number) =>
    d
      .query(
        `INSERT INTO import_attempts (id, job_id, number, state, created_at)
         VALUES (?, 'aaaaaaaaaaaaaaaa', ?, 'failed', 1)`,
      )
      .run(id, n)

  test('a retry records its own output beside the failed attempt, a source path stays unique', async () => {
    const d = await fresh()
    insertJob(d, 'aaaaaaaaaaaaaaaa')
    insertAttempt(d, 'a1a1a1a1a1a1a1a1', 1)
    insertAttempt(d, 'a2a2a2a2a2a2a2a2', 2)
    insertFile(d, 'f1f1f1f1f1f1f1f1', 'output', 'model.glb', 'a1a1a1a1a1a1a1a1')
    insertFile(d, 'f2f2f2f2f2f2f2f2', 'output', 'model.glb', 'a2a2a2a2a2a2a2a2')
    insertFile(d, 'r1r1r1r1r1r1r1r1', 'report', 'report.json', 'a1a1a1a1a1a1a1a1')
    insertFile(d, 'r2r2r2r2r2r2r2r2', 'report', 'report.json', 'a2a2a2a2a2a2a2a2')
    expect(() =>
      insertFile(d, 'f3f3f3f3f3f3f3f3', 'output', 'model.glb', 'a2a2a2a2a2a2a2a2'),
    ).toThrow()
    insertFile(d, 's1s1s1s1s1s1s1s1', 'source', 'model.blend')
    expect(() => insertFile(d, 's2s2s2s2s2s2s2s2', 'dependency', 'model.blend')).toThrow()
  })

  test('leaving running clears the lease; entering queued clears the expiry; set writes allowed fields', async () => {
    const d = await fresh()
    insertJob(d, 'aaaaaaaaaaaaaaaa', 'validating')
    d.query(`UPDATE import_jobs SET expires_at = 99`).run()
    expect(
      transitionJob(d, 'aaaaaaaaaaaaaaaa', 'validating', 'queued', 5, { manifestSha256: 'h' }),
    ).toBe(true)
    expect(d.query(`SELECT expires_at, manifest_sha256 FROM import_jobs`).get()).toEqual({
      expires_at: null,
      manifest_sha256: 'h',
    })
    transitionJob(d, 'aaaaaaaaaaaaaaaa', 'queued', 'running', 6, {
      leaseOwner: 'w1',
      leaseExpiresAt: 60,
      attemptCount: 1,
    })
    expect(d.query(`SELECT lease_owner, attempt_count FROM import_jobs`).get()).toEqual({
      lease_owner: 'w1',
      attempt_count: 1,
    })
    transitionJob(d, 'aaaaaaaaaaaaaaaa', 'running', 'failed', 7, {
      errorCode: 'isolation_unavailable',
      expiresAt: 1000,
    })
    expect(
      d
        .query(
          `SELECT state, lease_owner, lease_expires_at, error_code, expires_at FROM import_jobs`,
        )
        .get(),
    ).toEqual({
      state: 'failed',
      lease_owner: null,
      lease_expires_at: null,
      error_code: 'isolation_unavailable',
      expires_at: 1000,
    })
    expect(() =>
      transitionJob(d, 'aaaaaaaaaaaaaaaa', 'failed', 'queued', 8, { state: 'published' } as never),
    ).toThrow()
  })

  test('the shared opener turns foreign keys on and migrates', async () => {
    dir = mkdtempSync(join(tmpdir(), 'imports-open-'))
    db = await openImportDatabase(join(dir, 'nested', 'pascal.db'))
    expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(() =>
      db!
        .query(
          `INSERT INTO import_files (id, job_id, role, state, created_at, updated_at)
           VALUES ('bbbbbbbbbbbbbbbb', 'nojobnojobnojobn', 'source', 'present', 1, 1)`,
        )
        .run(),
    ).toThrow()
  })

  test('the input path follows the manifest rules; roles map to the manifest', () => {
    const root = importsRoot('/data/pascal.db')
    expect(attemptInputPath(root, 'aaaaaaaaaaaaaaaa', 'a1a1a1a1a1a1a1a1', 'tex/wood.png')).toBe(
      '/data/pascal.db.imports/aaaaaaaaaaaaaaaa/attempts/a1a1a1a1a1a1a1a1/input/tex/wood.png',
    )
    for (const bad of ['../x', '/abs', 'a//b', 'a\\b', ''])
      expect(() => attemptInputPath(root, 'aaaaaaaaaaaaaaaa', 'a1a1a1a1a1a1a1a1', bad)).toThrow()
    expect(manifestRoleOf('source')).toBe('primary')
    expect(manifestRoleOf('dependency')).toBe('dependency')
  })
})

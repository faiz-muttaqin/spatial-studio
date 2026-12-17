/**
 * The import pipeline's shared data contract: the SQLite tables, the job state machine and the
 * managed folder layout that the upload (roadmap phase 2) and the queue and managed storage
 * (phase 3) are built against. Each phase owns its own module and never edits the other's; this
 * file is changed only by the integrator. Who owns what:
 * docs/spatial-studio/IMPORT-PIPELINE-CONTRACT.md.
 */
import { resolve } from 'node:path'
import type { SqliteDatabase } from '../storage/sqlite-driver'

export const IMPORT_SCHEMA_VERSION = 1

const MiB = 1024 * 1024

/**
 * Production byte limits stay where they are (16 MiB, the item library's limit) until the
 * integrated benchmark justifies more; the contract's larger source ceilings (64 MiB a file) are
 * not enabled. Raising any of these needs that measurement first.
 */
export const IMPORT_LIMITS = {
  maxFileBytes: 16 * MiB,
  maxJobBytes: 16 * MiB,
  maxFilesPerJob: 64,
  uploadTokenTtlMs: 15 * 60 * 1000,
} as const

// ---------------------------------------------------------------- states

/** A job's life: upload, verification, queue, conversion, review, publication. */
export const JOB_STATES = [
  'uploading',
  'validating',
  'queued',
  'running',
  'review_ready',
  'publishing',
  'published',
  'failed',
  'cancelled',
  'expired',
] as const
export type JobState = (typeof JOB_STATES)[number]

/**
 * Every allowed move. `running` returns to `queued` when a lease expires or a retry is taken; a
 * failed publication returns to `review_ready`; a retry from `failed` or `review_ready` makes a
 * new attempt. `queued` and `review_ready` may fail directly (the reconciler fails a job whose
 * source went missing without running it), and an upload that dies while validating expires.
 * Terminal: `published`, `cancelled`, `expired`.
 */
export const JOB_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  uploading: ['validating', 'failed', 'cancelled', 'expired'],
  validating: ['queued', 'failed', 'cancelled', 'expired'],
  queued: ['running', 'failed', 'cancelled', 'expired'],
  running: ['queued', 'review_ready', 'failed', 'cancelled'],
  review_ready: ['publishing', 'queued', 'failed', 'cancelled', 'expired'],
  publishing: ['published', 'review_ready', 'failed'],
  published: [],
  failed: ['queued', 'expired'],
  cancelled: [],
  expired: [],
}

/** Who moves a job out of each state: the upload (phase 2) or the queue (phase 3). */
export const JOB_STATE_OWNER: Readonly<Record<JobState, 'upload' | 'queue'>> = {
  uploading: 'upload',
  validating: 'upload',
  queued: 'queue',
  running: 'queue',
  review_ready: 'queue',
  publishing: 'queue',
  published: 'queue',
  failed: 'queue',
  cancelled: 'queue',
  expired: 'queue',
}

export const UPLOAD_SESSION_STATES = [
  'open',
  'receiving',
  'complete',
  'failed',
  'cancelled',
  'expired',
] as const
export type UploadSessionState = (typeof UPLOAD_SESSION_STATES)[number]

/**
 * `source` and `dependency` are what the user sent: the manifest's `primary` entry is stored as
 * `source` (exactly one per job) and `dependency` stays `dependency`. The rest an attempt produced.
 */
export const FILE_ROLES = ['source', 'dependency', 'output', 'preview', 'report', 'log'] as const
export type FileRole = (typeof FILE_ROLES)[number]

/** `staging` is partial or unverified; `present` verified and in place; `deleted` reclaimed. */
export const FILE_STATES = ['staging', 'present', 'deleted'] as const
export type FileState = (typeof FILE_STATES)[number]

export const ATTEMPT_STATES = ['leased', 'running', 'succeeded', 'failed', 'cancelled'] as const
export type AttemptState = (typeof ATTEMPT_STATES)[number]

// ---------------------------------------------------------------- tables

const oneOf = (column: string, values: readonly string[]) =>
  `CHECK (${column} IN (${values.map((v) => `'${v}'`).join(', ')}))`

/**
 * Creates the import tables if they are missing. Idempotent and additive: it never alters the
 * scene tables, so old databases keep loading (E-003). Times are epoch milliseconds.
 */
export function migrateImportTables(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS import_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS import_jobs (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL ${oneOf('state', JOB_STATES)},
      version INTEGER NOT NULL DEFAULT 1,
      principal TEXT NOT NULL ${oneOf('principal', ['admin', 'scene-token'])},
      profile TEXT NOT NULL,
      retention TEXT NOT NULL DEFAULT 'ephemeral' ${oneOf('retention', ['ephemeral', 'retain-source', 'retain-all'])},
      manifest_sha256 TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT,
      lease_expires_at INTEGER,
      error_code TEXT,
      error_detail TEXT,
      published_item_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS import_jobs_by_state ON import_jobs (state, updated_at);
    CREATE TABLE IF NOT EXISTS import_files (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES import_jobs (id) ON DELETE CASCADE,
      attempt_id TEXT REFERENCES import_attempts (id) ON DELETE CASCADE,
      role TEXT NOT NULL ${oneOf('role', FILE_ROLES)},
      manifest_path TEXT,
      bytes INTEGER,
      sha256 TEXT,
      state TEXT NOT NULL ${oneOf('state', FILE_STATES)},
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (job_id, role, manifest_path)
    );
    CREATE INDEX IF NOT EXISTS import_files_by_job ON import_files (job_id, state);
    CREATE TABLE IF NOT EXISTS import_upload_sessions (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES import_jobs (id) ON DELETE CASCADE,
      file_id TEXT NOT NULL REFERENCES import_files (id) ON DELETE CASCADE,
      token_sha256 TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL ${oneOf('state', UPLOAD_SESSION_STATES)},
      max_bytes INTEGER NOT NULL,
      received_bytes INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS import_upload_sessions_by_job ON import_upload_sessions (job_id);
    CREATE TABLE IF NOT EXISTS import_attempts (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES import_jobs (id) ON DELETE CASCADE,
      number INTEGER NOT NULL,
      state TEXT NOT NULL ${oneOf('state', ATTEMPT_STATES)},
      route TEXT,
      worker TEXT,
      started_at INTEGER,
      finished_at INTEGER,
      failure_code TEXT,
      report_sha256 TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (job_id, number)
    );
  `)
  db.query(
    `INSERT INTO import_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT (key) DO NOTHING`,
  ).run(String(IMPORT_SCHEMA_VERSION))
}

/**
 * Moves a job from `from` to `to` if, and only if, it is still in `from`: the guarded update is
 * the only way a state changes, so two processes cannot both make the same move. Returns false
 * when another writer got there first. An illegal move is a programming error and throws.
 */
export function transitionJob(
  db: SqliteDatabase,
  jobId: string,
  from: JobState,
  to: JobState,
  now: number = Date.now(),
): boolean {
  if (!JOB_TRANSITIONS[from].includes(to))
    throw new Error(`import job ${jobId}: ${from} -> ${to} is not an allowed move`)
  const result = db
    .query(
      `UPDATE import_jobs SET state = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND state = ?`,
    )
    .run(to, now, jobId, from)
  return result.changes === 1
}

// ---------------------------------------------------------------- layout

/** Ids are server-generated (`randomId()` from core): lower-case base36, nothing a path can hide in. */
export const IMPORT_ID = /^[0-9a-z]{16,32}$/

const checkId = (what: string, id: string) => {
  if (!IMPORT_ID.test(id)) throw new Error(`import ${what} id ${JSON.stringify(id)} is not valid`)
  return id
}

/**
 * Managed storage beside the database, like `.artifacts` and `.items`:
 *
 *     <db>.imports/<job>/staging/<file>.part      bytes still arriving (upload owns)
 *     <db>.imports/<job>/source/<file>            verified source, read-only (upload writes once)
 *     <db>.imports/<job>/attempts/<attempt>/{input,scratch,output,logs}   (queue owns)
 *
 * File names on disk are server ids; a manifest path is metadata only and never touches disk,
 * with one exception: an attempt's `input/`, where the supervisor places the sources at their
 * manifest paths (converter contract §3) after the attempt's preflight passes. Create the job row
 * before the job's directory: the reconciler removes directories that have no job.
 */
export const importsRoot = (databasePath: string) => `${resolve(databasePath)}.imports`
export const jobDir = (root: string, jobId: string) => `${root}/${checkId('job', jobId)}`
export const stagingPath = (root: string, jobId: string, fileId: string) =>
  `${jobDir(root, jobId)}/staging/${checkId('file', fileId)}.part`
export const sourcePath = (root: string, jobId: string, fileId: string) =>
  `${jobDir(root, jobId)}/source/${checkId('file', fileId)}`
export const attemptDir = (root: string, jobId: string, attemptId: string) =>
  `${jobDir(root, jobId)}/attempts/${checkId('attempt', attemptId)}`

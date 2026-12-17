import { readdirSync } from 'node:fs'
import {
  attemptDir,
  IMPORT_ID,
  type JobState,
  jobDir,
  sourcePath,
  transitionJob,
} from '../contract'
import { immediate } from './database'
import {
  lstatOrNull,
  managedFileStats,
  newTally,
  pruneManaged,
  type RemovalTally,
  removeManaged,
} from './safe-fs'
import type { ImportAttemptRow, ImportFileRow, ImportJobRow, ImportQueue } from './store'

const HOUR = 60 * 60 * 1000

/** Error details are plain text and bounded, like the contract's `failure.detail`. */
export const MAX_ERROR_DETAIL = 4096
export const boundDetail = (detail: string) =>
  detail.length > MAX_ERROR_DETAIL ? `${detail.slice(0, MAX_ERROR_DETAIL - 1)}…` : detail

export interface ReconcileOptions {
  /** `failed` and `review_ready` jobs expire after this long in that state. Default 24 h. */
  finishedRetentionMs?: number
  /**
   * How long after it started an attempt whose process was never confirmed ended is left alone.
   * A lost lease or a dead supervisor does not stop the converter, so its directory may still be
   * written until the runner's wall-time limit stops it. That limit must not depend on the
   * supervisor (see `RunningConversion`); no runner in this build starts a process. Default
   * 10 min (the contract's 300 s wall time plus the kill grace, with margin).
   */
  abandonedGraceMs?: number
  /** A job directory with no job row is removed only after this long unchanged. Default 1 h. */
  orphanGraceMs?: number
}

export const DEFAULT_RECONCILE: Required<ReconcileOptions> = {
  finishedRetentionMs: 24 * HOUR,
  abandonedGraceMs: 10 * 60 * 1000,
  orphanGraceMs: HOUR,
}

export interface ReconcileReport {
  /** Jobs whose lease expired and went back to `queued`. */
  leasesRequeued: string[]
  /** Jobs whose lease expired on their last allowed attempt and went to `failed`. */
  leasesFailed: string[]
  /** Attempts left `leased`/`running` that were not their job's live attempt. */
  staleAttempts: string[]
  /** Queued jobs that had already used every attempt, moved to `failed`. */
  attemptLimitFailed: string[]
  uploadsExpired: string[]
  finishedExpired: string[]
  /** Rows retention no longer keeps (and staging leftovers), marked `deleted` before removal. */
  filesReleased: number
  /** Files recorded `present` that were missing, not regular files, or the wrong size. */
  missingFiles: string[]
  jobsFailedForMissingFiles: string[]
  removedFiles: number
  removedDirs: number
  reclaimedBytes: number
  /** Entries under the imports root that no contract helper names; reported, never touched. */
  unknownEntries: string[]
  errors: string[]
}

/** True when a run changed nothing: a second run straight after a first must be quiet. */
export const isQuiet = (r: ReconcileReport) =>
  r.leasesRequeued.length +
    r.leasesFailed.length +
    r.staleAttempts.length +
    r.attemptLimitFailed.length +
    r.uploadsExpired.length +
    r.finishedExpired.length +
    r.filesReleased +
    r.missingFiles.length +
    r.jobsFailedForMissingFiles.length +
    r.removedFiles +
    r.removedDirs +
    r.errors.length ===
  0

/** States housekeeping never deletes from: the upload owns the first two, publication the last. */
const HANDS_OFF: ReadonlySet<JobState> = new Set(['uploading', 'validating', 'publishing'])

/**
 * Start-up and periodic recovery, then retention. Each pass reads, then makes each change in its
 * own short transaction guarded by the state it read, and only then touches the disk, so a crash
 * at any point leaves something the next run finishes. Running it twice in a row changes nothing
 * the second time.
 */
export function reconcile(
  queue: ImportQueue,
  now: number,
  options: ReconcileOptions = {},
): ReconcileReport {
  const settings = { ...DEFAULT_RECONCILE, ...options }
  const report: ReconcileReport = {
    leasesRequeued: [],
    leasesFailed: [],
    staleAttempts: [],
    attemptLimitFailed: [],
    uploadsExpired: [],
    finishedExpired: [],
    filesReleased: 0,
    missingFiles: [],
    jobsFailedForMissingFiles: [],
    removedFiles: 0,
    removedDirs: 0,
    reclaimedBytes: 0,
    unknownEntries: [],
    errors: [],
  }
  releaseExpiredLeases(queue, now, report)
  failStaleAttempts(queue, report)
  failExhaustedQueuedJobs(queue, now, report)
  expireAbandonedUploads(queue, now, report)
  expireFinishedJobs(queue, now, settings.finishedRetentionMs, report)
  report.filesReleased += releaseUnkeptFiles(queue, now)
  checkRecordedFiles(queue, now, report)
  const tally = newTally(() => queue.step('reconcile:removing'))
  sweep(queue, now, settings, tally, report)
  report.removedFiles = tally.removedFiles
  report.removedDirs = tally.removedDirs
  report.reclaimedBytes = tally.reclaimedBytes
  report.errors.push(...tally.errors)
  return report
}

/** Applies retention to one job and brings its directory to what it keeps. Used after each attempt. */
export function tidyJob(
  queue: ImportQueue,
  jobId: string,
  now: number,
  options: ReconcileOptions = {},
): RemovalTally {
  const tally = newTally(() => queue.step('reconcile:removing'))
  releaseUnkeptFiles(queue, now, jobId)
  const job = queue.getJob(jobId)
  if (job) sweepJobReportingErrors(queue, job, now, { ...DEFAULT_RECONCILE, ...options }, tally)
  return tally
}

// ---------------------------------------------------------------- database passes

function releaseExpiredLeases(queue: ImportQueue, now: number, report: ReconcileReport) {
  const { db } = queue
  const expired = db
    .query(
      `SELECT id FROM import_jobs WHERE state = 'running'
       AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
    )
    .all(now) as { id: string }[]
  for (const { id } of expired) {
    const outcome = immediate(db, () => {
      const job = queue.getJob(id)
      if (job?.state !== 'running' || (job.lease_expires_at ?? 0) > now) return null
      db.query(
        `UPDATE import_attempts SET state = 'failed', failure_code = 'internal_error'
         WHERE job_id = ? AND state IN ('leased', 'running')`,
      ).run(id)
      const last = job.attempt_count >= queue.maxAttempts
      if (!transitionJob(db, id, 'running', last ? 'failed' : 'queued', now)) return null
      db.query(
        `UPDATE import_jobs SET lease_owner = NULL, lease_expires_at = NULL,
           error_code = 'internal_error', error_detail = ? WHERE id = ?`,
      ).run(
        `attempt ${job.attempt_count}: the worker stopped renewing its lease${last ? '; no attempts left' : ''}`,
        id,
      )
      return last ? 'failed' : 'requeued'
    })
    if (outcome === 'requeued') report.leasesRequeued.push(id)
    if (outcome === 'failed') report.leasesFailed.push(id)
    if (outcome) queue.step('reconcile:lease-released')
  }
}

function failStaleAttempts(queue: ImportQueue, report: ReconcileReport) {
  const { db } = queue
  const stale = immediate(db, () => {
    const rows = db
      .query(
        `SELECT a.id FROM import_attempts a
         WHERE a.state IN ('leased', 'running') AND NOT EXISTS (
           SELECT 1 FROM import_jobs j
           WHERE j.id = a.job_id AND j.state = 'running' AND j.attempt_count = a.number)`,
      )
      .all() as { id: string }[]
    const mark = db.query(
      `UPDATE import_attempts SET state = 'failed', failure_code = 'internal_error' WHERE id = ?`,
    )
    for (const row of rows) mark.run(row.id)
    return rows.map((r) => r.id)
  })
  report.staleAttempts.push(...stale)
}

function failExhaustedQueuedJobs(queue: ImportQueue, now: number, report: ReconcileReport) {
  const rows = queue.db
    .query(`SELECT id FROM import_jobs WHERE state = 'queued' AND attempt_count >= ?`)
    .all(queue.maxAttempts) as { id: string }[]
  for (const { id } of rows) {
    const detail = `queued with every one of ${queue.maxAttempts} attempts used`
    if (
      immediate(queue.db, () =>
        failInTransaction(queue.db, id, 'queued', 'internal_error', detail, now),
      )
    )
      report.attemptLimitFailed.push(id)
  }
}

function expireAbandonedUploads(queue: ImportQueue, now: number, report: ReconcileReport) {
  const { db } = queue
  const rows = db
    .query(
      `SELECT id FROM import_jobs WHERE state = 'uploading'
       AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .all(now) as { id: string }[]
  for (const { id } of rows) {
    const expired = immediate(db, () => {
      if (!transitionJob(db, id, 'uploading', 'expired', now)) return false
      db.query(
        `UPDATE import_upload_sessions SET state = 'expired', updated_at = ?
         WHERE job_id = ? AND state IN ('open', 'receiving')`,
      ).run(now, id)
      db.query(
        `UPDATE import_files SET state = 'deleted', updated_at = ? WHERE job_id = ? AND state = 'staging'`,
      ).run(now, id)
      return true
    })
    if (expired) {
      report.uploadsExpired.push(id)
      queue.step('reconcile:upload-expired')
    }
  }
}

function expireFinishedJobs(
  queue: ImportQueue,
  now: number,
  retentionMs: number,
  report: ReconcileReport,
) {
  const rows = queue.db
    .query(
      `SELECT id, state FROM import_jobs
       WHERE state IN ('failed', 'review_ready') AND updated_at + ? <= ?`,
    )
    .all(retentionMs, now) as { id: string; state: 'failed' | 'review_ready' }[]
  for (const { id, state } of rows) {
    if (immediate(queue.db, () => transitionJob(queue.db, id, state, 'expired', now))) {
      report.finishedExpired.push(id)
      queue.step('reconcile:finished-expired')
    }
  }
}

/**
 * Retention, as rows: what a job no longer keeps is marked `deleted` first, in one transaction
 * whose conditions are the job's state and retention, and only then removed from disk by the
 * sweep. Terminal states never change, so the condition cannot go stale. A crash between the two
 * leaves files no row keeps, which the next sweep removes.
 * - `published`, `cancelled`, `expired` with `ephemeral`: everything (the published item lives in
 *   the library, outside the imports root; the rows stay as the compact record, hashes included);
 * - the same with `retain-source`: everything but the source; `retain-all`: nothing;
 * - staging rows of any job the upload no longer owns.
 */
function releaseUnkeptFiles(queue: ImportQueue, now: number, jobId: string | null = null): number {
  const { db } = queue
  const terminal = `state IN ('published', 'cancelled', 'expired')`
  const only = jobId ? 'AND id = ?' : ''
  const params = (jobId ? [now, jobId] : [now]) as [number, ...string[]]
  return immediate(
    db,
    () =>
      db
        .query(
          `UPDATE import_files SET state = 'deleted', updated_at = ?
           WHERE state = 'staging' AND job_id IN (SELECT id FROM import_jobs
             WHERE state NOT IN ('uploading', 'validating', 'publishing') ${only})`,
        )
        .run(...params).changes +
      db
        .query(
          `UPDATE import_files SET state = 'deleted', updated_at = ?
           WHERE state = 'present' AND job_id IN (SELECT id FROM import_jobs
             WHERE ${terminal} AND retention = 'ephemeral' ${only})`,
        )
        .run(...params).changes +
      db
        .query(
          `UPDATE import_files SET state = 'deleted', updated_at = ?
           WHERE state = 'present' AND role NOT IN ('source', 'dependency')
             AND job_id IN (SELECT id FROM import_jobs
               WHERE ${terminal} AND retention = 'retain-source' ${only})`,
        )
        .run(...params).changes,
  )
}

/** Where a recorded file lives, or null for a row that names no managed path. */
function recordedPath(root: string, file: ImportFileRow): string | null {
  if (file.role === 'source' || file.role === 'dependency')
    return sourcePath(root, file.job_id, file.id)
  const prefix = file.attempt_id ? `attempts/${file.attempt_id}/` : null
  if (!prefix || !file.manifest_path?.startsWith(prefix)) return null
  const rest = file.manifest_path.slice(prefix.length).split('/')
  if (rest.some((p) => p === '' || p === '.' || p === '..' || p.includes('\0'))) return null
  return `${attemptDir(root, file.job_id, file.attempt_id!)}/${rest.join('/')}`
}

function checkRecordedFiles(queue: ImportQueue, now: number, report: ReconcileReport) {
  const { db, root } = queue
  // Running jobs are the worker's (its staging step verifies every byte).
  const files = db
    .query(
      `SELECT f.* FROM import_files f JOIN import_jobs j ON j.id = f.job_id
       WHERE f.state = 'present'
         AND j.state NOT IN ('uploading', 'validating', 'running', 'publishing')`,
    )
    .all() as ImportFileRow[]
  const missingByJob = new Map<string, ImportFileRow[]>()
  for (const file of files) {
    const path = recordedPath(root, file)
    let stats: ReturnType<typeof managedFileStats>
    try {
      stats = path ? managedFileStats(root, path) : null
    } catch (error) {
      // Unreadable is not missing: report it and leave the row as it is.
      report.errors.push(
        `file ${file.id}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`,
      )
      continue
    }
    if (stats && (file.bytes === null || stats.size === file.bytes)) continue
    missingByJob.set(file.job_id, [...(missingByJob.get(file.job_id) ?? []), file])
  }
  for (const [jobId, missing] of missingByJob) {
    // One transaction marks the rows and fails the job, so no crash can separate the two. The
    // job is read again inside it: if a claim or an upload took it meanwhile, it is left alone.
    const outcome = immediate(db, () => {
      const job = queue.getJob(jobId)
      if (!job || CHECKED_STATES.has(job.state) === false) return null
      const mark = db.query(
        `UPDATE import_files SET state = 'deleted', updated_at = ? WHERE id = ? AND state = 'present'`,
      )
      const marked = missing.filter((f) => mark.run(now, f.id).changes === 1)
      const detail = `${marked.length} recorded file(s) missing or changed on disk: ${marked
        .map((f) => `${f.role} ${f.id}`)
        .join(', ')}`
      const failed =
        marked.length > 0 &&
        (job.state === 'queued' || job.state === 'review_ready') &&
        failInTransaction(db, jobId, job.state, 'manifest_mismatch', detail, now)
      return { marked: marked.map((f) => f.id), failed }
    })
    if (!outcome?.marked.length) continue
    report.missingFiles.push(...outcome.marked)
    if (outcome.failed) report.jobsFailedForMissingFiles.push(jobId)
    queue.step('reconcile:file-missing')
  }
}

/** States whose recorded files reconcile checks; the others belong to a worker, the upload or the publisher. */
const CHECKED_STATES: ReadonlySet<JobState> = new Set([
  'queued',
  'failed',
  'review_ready',
  'published',
  'cancelled',
  'expired',
])

/**
 * Moves a `queued` or `review_ready` job to `failed` without running anything; call it inside a
 * transaction. The contract has no direct move from either state to `failed`, so this walks the
 * allowed moves (through `running`, and from `review_ready` through `queued`) in that one
 * transaction: no other process ever sees the intermediate states, and no attempt is recorded
 * because none ran. False when the job had already left `from`.
 */
function failInTransaction(
  db: ImportQueue['db'],
  jobId: string,
  from: 'queued' | 'review_ready',
  code: string,
  detail: string,
  now: number,
): boolean {
  const path: JobState[] =
    from === 'queued'
      ? ['queued', 'running', 'failed']
      : ['review_ready', 'queued', 'running', 'failed']
  if (!transitionJob(db, jobId, path[0]!, path[1]!, now)) return false
  for (let i = 2; i < path.length; i++)
    if (!transitionJob(db, jobId, path[i - 1]!, path[i]!, now))
      throw new Error(`import job ${jobId} moved inside its own transaction`)
  db.query(
    `UPDATE import_jobs SET error_code = ?, error_detail = ?, lease_owner = NULL,
       lease_expires_at = NULL WHERE id = ?`,
  ).run(code, boundDetail(detail), jobId)
  return true
}

// ---------------------------------------------------------------- files

function sweep(
  queue: ImportQueue,
  now: number,
  settings: Required<ReconcileOptions>,
  tally: RemovalTally,
  report: ReconcileReport,
) {
  const { root } = queue
  let names: string[]
  try {
    names = readdirSync(root)
  } catch (error) {
    report.errors.push(`imports root: ${(error as NodeJS.ErrnoException).code ?? String(error)}`)
    return
  }
  for (const name of names.sort()) {
    if (!IMPORT_ID.test(name)) {
      report.unknownEntries.push(name)
      continue
    }
    const job = queue.getJob(name)
    if (job) {
      sweepJobReportingErrors(queue, job, now, settings, tally)
      continue
    }
    // No job row: an orphan, unless a writer is between creating the directory and its row.
    const stats = lstatOrNull(jobDir(root, name))
    if (stats && stats.mtimeMs + settings.orphanGraceMs <= now)
      removeManaged(root, jobDir(root, name), tally)
  }
}

/** One unreadable entry must not stop housekeeping for every other job. */
function sweepJobReportingErrors(
  queue: ImportQueue,
  job: ImportJobRow,
  now: number,
  settings: Required<ReconcileOptions>,
  tally: RemovalTally,
) {
  try {
    sweepJob(queue, job, now, settings, tally)
  } catch (error) {
    tally.errors.push(`job ${job.id}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`)
  }
}

/**
 * Brings one job's directory to what its rows keep: the files recorded `present` (retention has
 * already marked the rest `deleted`), plus the whole directory of any attempt that may still have
 * a live process. Everything else under the job directory goes: staging leftovers, unrecorded
 * attempt files, finished attempts with nothing recorded, and anything planted there.
 *
 * Each directory is judged from rows read when it is visited: the claim commits an attempt's row
 * before its directory exists, and `complete` commits an attempt's files together with its end,
 * so neither a concurrent claim nor a concurrent completion can lose a directory or a file.
 */
function sweepJob(
  queue: ImportQueue,
  job: ImportJobRow,
  now: number,
  settings: Required<ReconcileOptions>,
  tally: RemovalTally,
) {
  if (HANDS_OFF.has(job.state)) return
  const { root } = queue
  const dir = jobDir(root, job.id)
  const stats = lstatOrNull(dir)
  if (!stats) return
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    removeManaged(root, dir, tally)
    return
  }
  for (const name of listOrReport(root, dir, tally)) {
    const path = `${dir}/${name}`
    if (name === 'attempts') sweepAttempts(queue, job, path, now, settings, tally)
    else if (name === 'source') pruneManaged(root, path, presentPaths(queue, job.id, null), tally)
    else removeManaged(root, path, tally)
  }
  if (listOrReport(root, dir, tally).length === 0) removeManaged(root, dir, tally)
}

function sweepAttempts(
  queue: ImportQueue,
  job: ImportJobRow,
  dir: string,
  now: number,
  settings: Required<ReconcileOptions>,
  tally: RemovalTally,
) {
  const { root } = queue
  const stats = lstatOrNull(dir)
  if (!stats) return
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    removeManaged(root, dir, tally)
    return
  }
  for (const name of listOrReport(root, dir, tally)) {
    if (!IMPORT_ID.test(name)) {
      removeManaged(root, `${dir}/${name}`, tally)
      continue
    }
    const path = attemptDir(root, job.id, name)
    const attempt = queue.getAttempt(name)
    if (attempt?.job_id !== job.id) removeManaged(root, path, tally)
    else if (!mayStillRun(attempt, now, settings.abandonedGraceMs))
      pruneManaged(root, path, presentPaths(queue, job.id, attempt.id), tally)
  }
  if (listOrReport(root, dir, tally).length === 0) removeManaged(root, dir, tally)
}

/** Paths of the files recorded `present`: the job's source (`attemptId` null) or one attempt's. */
function presentPaths(queue: ImportQueue, jobId: string, attemptId: string | null): Set<string> {
  const rows = (
    attemptId
      ? queue.db
          .query(
            `SELECT * FROM import_files WHERE attempt_id = ? AND job_id = ? AND state = 'present'`,
          )
          .all(attemptId, jobId)
      : queue.db
          .query(
            `SELECT * FROM import_files WHERE job_id = ? AND state = 'present'
             AND role IN ('source', 'dependency')`,
          )
          .all(jobId)
  ) as ImportFileRow[]
  const paths = new Set<string>()
  for (const row of rows) {
    const path = recordedPath(queue.root, row)
    if (path) paths.add(path)
  }
  return paths
}

function listOrReport(root: string, dir: string, tally: RemovalTally): string[] {
  try {
    return readdirSync(dir).sort()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT')
      tally.errors.push(`${dir.slice(root.length + 1)}: ${code ?? String(error)}`)
    return []
  }
}

function mayStillRun(attempt: ImportAttemptRow, now: number, graceMs: number): boolean {
  if (attempt.state === 'leased' || attempt.state === 'running') return true
  if (attempt.finished_at !== null) return false
  return (attempt.started_at ?? attempt.created_at) + graceMs > now
}

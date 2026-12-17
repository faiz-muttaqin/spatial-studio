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
  removeIfEmpty,
  removeManaged,
  TOMBSTONE,
} from './safe-fs'
import type { ImportAttemptRow, ImportFileRow, ImportJobRow, ImportQueue } from './store'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE

/** Error details are plain text and bounded, like the contract's `failure.detail`. */
export const MAX_ERROR_DETAIL = 4096
export const boundDetail = (detail: string) =>
  detail.length > MAX_ERROR_DETAIL ? `${detail.slice(0, MAX_ERROR_DETAIL - 1)}…` : detail

export interface ReconcileOptions {
  /**
   * `full` (the default, and what the worker runs at start-up and hourly) checks every job and
   * scans the whole imports root. `recent` (the worker's minute-by-minute run) does every
   * database pass but checks and sweeps only jobs that can still change (`queued`, `running`,
   * `failed`, `review_ready`) and terminal jobs that changed at or after `since`, and does not
   * scan the root: a job that is terminal and already tidied has nothing to do.
   */
  scope?: 'full' | 'recent'
  since?: number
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
  /** A job that waits in `queued` longer than this is failed, so sources do not pile up. 24 h. */
  maxQueuedMs?: number
  /** A job left in `publishing` longer than this goes back to `review_ready`. Default 30 min. */
  publishingTimeoutMs?: number
  /** Rows handled between two yields to the event loop. Default 100. */
  batchSize?: number
}

export const DEFAULT_RECONCILE: Required<Omit<ReconcileOptions, 'since'>> = {
  scope: 'full',
  abandonedGraceMs: 10 * MINUTE,
  orphanGraceMs: HOUR,
  maxQueuedMs: 24 * HOUR,
  publishingTimeoutMs: 30 * MINUTE,
  batchSize: 100,
}

type Settings = Required<Omit<ReconcileOptions, 'since'>> & { since: number | null }

export interface ReconcileReport {
  scope: 'full' | 'recent'
  /** Jobs whose lease expired and went back to `queued`. */
  leasesRequeued: string[]
  /** Jobs whose lease expired on their last allowed attempt and went to `failed`. */
  leasesFailed: string[]
  /** Attempts left `leased`/`running` that were not their job's live attempt. */
  staleAttempts: string[]
  /** Queued jobs that had already used every attempt, moved to `failed`. */
  attemptLimitFailed: string[]
  /** Queued jobs that waited longer than `maxQueuedMs`, moved to `failed`. */
  queuedTooLong: string[]
  /** Jobs stuck in `publishing`, moved back to `review_ready`. */
  publishingRecovered: string[]
  /** `uploading`/`validating` jobs past their `expires_at`, moved to `expired`. */
  uploadsExpired: string[]
  /** `failed`/`review_ready` jobs past their retention, moved to `expired`. */
  finishedExpired: string[]
  /** Rows retention no longer keeps (and staging leftovers), marked `deleted` before removal. */
  filesReleased: number
  /** Files recorded `present` that were missing, not regular files, or the wrong size. */
  missingFiles: string[]
  /** File rows naming no valid path (a corrupt id): marked `deleted`, their job failed. */
  corruptFiles: string[]
  jobsFailedForMissingFiles: string[]
  removedFiles: number
  removedDirs: number
  /** Allocated bytes freed (`blocks × 512`), counting a file only when its last link went. */
  reclaimedBytes: number
  /** Entries under the imports root that no contract helper names; reported, never touched. */
  unknownEntries: string[]
  /** One line per pass, row or path that failed; the rest of the run went on. */
  errors: string[]
}

/** True when a run changed nothing: a second run straight after a first must be quiet. */
export const isQuiet = (r: ReconcileReport) =>
  r.leasesRequeued.length +
    r.leasesFailed.length +
    r.staleAttempts.length +
    r.attemptLimitFailed.length +
    r.queuedTooLong.length +
    r.publishingRecovered.length +
    r.uploadsExpired.length +
    r.finishedExpired.length +
    r.filesReleased +
    r.missingFiles.length +
    r.corruptFiles.length +
    r.jobsFailedForMissingFiles.length +
    r.removedFiles +
    r.removedDirs +
    r.errors.length ===
  0

/** States housekeeping never deletes from: the upload owns the first two, publication the last. */
const HANDS_OFF: ReadonlySet<JobState> = new Set(['uploading', 'validating', 'publishing'])
const TERMINAL = `('published', 'cancelled', 'expired')`

const message = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? String(error)
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * Start-up and periodic recovery, then retention. Every pass runs whatever the others did: a
 * pass that throws (a full disk, a locked database) is reported and the next one still runs, so
 * the sweep that frees space is never skipped. Within a pass each row is handled on its own, so
 * one corrupt row is reported and skipped. Each change is its own short transaction guarded by
 * the state it re-reads; only then is the disk touched, so a crash anywhere leaves work the next
 * run finishes. Passes yield to the event loop every `batchSize` rows. Running it twice in a row
 * changes nothing the second time.
 */
export async function reconcile(
  queue: ImportQueue,
  now: number,
  options: ReconcileOptions = {},
): Promise<ReconcileReport> {
  const settings: Settings = { ...DEFAULT_RECONCILE, ...options, since: options.since ?? null }
  if (settings.scope === 'recent' && settings.since === null) settings.scope = 'full'
  const report: ReconcileReport = {
    scope: settings.scope,
    leasesRequeued: [],
    leasesFailed: [],
    staleAttempts: [],
    attemptLimitFailed: [],
    queuedTooLong: [],
    publishingRecovered: [],
    uploadsExpired: [],
    finishedExpired: [],
    filesReleased: 0,
    missingFiles: [],
    corruptFiles: [],
    jobsFailedForMissingFiles: [],
    removedFiles: 0,
    removedDirs: 0,
    reclaimedBytes: 0,
    unknownEntries: [],
    errors: [],
  }
  const tally = newTally(
    () => queue.step('reconcile:removing'),
    (dir) => queue.step('reconcile:removal-verified', dir),
  )
  const passes: [string, () => void | Promise<void>][] = [
    ['leases', () => releaseExpiredLeases(queue, now, settings, report)],
    ['stale attempts', () => failStaleAttempts(queue, report)],
    ['queued jobs', () => failQueuedJobs(queue, now, settings, report)],
    ['publishing', () => recoverStalePublishing(queue, now, settings, report)],
    ['uploads', () => expireAbandonedUploads(queue, now, settings, report)],
    ['finished jobs', () => expireFinishedJobs(queue, now, settings, report)],
    [
      'retention',
      () => {
        report.filesReleased += releaseUnkeptFiles(queue, now, settings)
      },
    ],
    ['recorded files', () => checkRecordedFiles(queue, now, settings, report)],
    ['sweep', () => sweep(queue, now, settings, tally, report)],
  ]
  for (const [name, pass] of passes) {
    try {
      await pass()
    } catch (error) {
      report.errors.push(`${name}: ${message(error)}`)
    }
    await yieldToEventLoop()
  }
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
  const settings: Settings = { ...DEFAULT_RECONCILE, ...options, since: null }
  const tally = newTally(
    () => queue.step('reconcile:removing'),
    (dir) => queue.step('reconcile:removal-verified', dir),
  )
  try {
    releaseUnkeptFiles(queue, now, settings, jobId)
    const job = queue.getJob(jobId)
    if (job) sweepJob(queue, job, now, settings, tally)
  } catch (error) {
    tally.errors.push(`job ${jobId}: ${message(error)}`)
  }
  return tally
}

/** Runs `handle` for each row on its own, reporting a row that throws, yielding between batches. */
async function eachRow<T extends { id: string }>(
  rows: readonly T[],
  settings: Settings,
  report: ReconcileReport,
  label: string,
  handle: (row: T) => void,
): Promise<void> {
  for (const [i, row] of rows.entries()) {
    if (i > 0 && i % settings.batchSize === 0) await yieldToEventLoop()
    try {
      handle(row)
    } catch (error) {
      report.errors.push(`${label} ${row.id}: ${message(error)}`)
    }
  }
}

// ---------------------------------------------------------------- database passes

function releaseExpiredLeases(
  queue: ImportQueue,
  now: number,
  settings: Settings,
  report: ReconcileReport,
) {
  const { db } = queue
  const rows = db
    .query(
      `SELECT id FROM import_jobs WHERE state = 'running'
       AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
    )
    .all(now) as { id: string }[]
  return eachRow(rows, settings, report, 'lease of job', ({ id }) => {
    const outcome = immediate(db, () => {
      const job = queue.getJob(id)
      if (job?.state !== 'running' || (job.lease_expires_at ?? 0) > now) return null
      db.query(
        `UPDATE import_attempts SET state = 'failed', failure_code = 'internal_error'
         WHERE job_id = ? AND state IN ('leased', 'running')`,
      ).run(id)
      const last = job.attempt_count >= queue.maxAttempts
      const detail = `attempt ${job.attempt_count}: the worker stopped renewing its lease${last ? '; no attempts left' : ''}`
      const moved = last
        ? transitionJob(db, id, 'running', 'failed', now, {
            errorCode: 'internal_error',
            errorDetail: detail,
            expiresAt: now + queue.finishedRetentionMs,
          })
        : transitionJob(db, id, 'running', 'queued', now, {
            errorCode: 'internal_error',
            errorDetail: detail,
          })
      if (!moved) return null
      return last ? 'failed' : 'requeued'
    })
    if (outcome === 'requeued') report.leasesRequeued.push(id)
    if (outcome === 'failed') report.leasesFailed.push(id)
    if (outcome) queue.step('reconcile:lease-released')
  })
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

/**
 * Fails queued jobs that cannot or will not run: those that used every attempt (the limit was
 * lowered), and those that have waited longer than `maxQueuedMs` (no worker is taking jobs), so
 * that their sources do not pile up; retention then reclaims them.
 */
function failQueuedJobs(
  queue: ImportQueue,
  now: number,
  settings: Settings,
  report: ReconcileReport,
) {
  const { db } = queue
  const rows = db
    .query(
      `SELECT id FROM import_jobs WHERE state = 'queued'
       AND (attempt_count >= ? OR updated_at + ? <= ?)`,
    )
    .all(queue.maxAttempts, settings.maxQueuedMs, now) as { id: string }[]
  return eachRow(rows, settings, report, 'queued job', ({ id }) => {
    const outcome = immediate(db, () => {
      const job = queue.getJob(id)
      if (job?.state !== 'queued') return null
      const exhausted = job.attempt_count >= queue.maxAttempts
      if (!exhausted && job.updated_at + settings.maxQueuedMs > now) return null
      const detail = exhausted
        ? `queued with every one of ${queue.maxAttempts} attempts used`
        : `waited in the queue for more than ${Math.round(settings.maxQueuedMs / MINUTE)} minutes; no worker took it`
      const moved = transitionJob(db, id, 'queued', 'failed', now, {
        errorCode: 'internal_error',
        errorDetail: detail,
        expiresAt: now + queue.finishedRetentionMs,
      })
      return moved ? (exhausted ? 'exhausted' : 'too-long') : null
    })
    if (outcome === 'exhausted') report.attemptLimitFailed.push(id)
    if (outcome === 'too-long') report.queuedTooLong.push(id)
  })
}

function recoverStalePublishing(
  queue: ImportQueue,
  now: number,
  settings: Settings,
  report: ReconcileReport,
) {
  const { db } = queue
  const rows = db
    .query(`SELECT id FROM import_jobs WHERE state = 'publishing' AND updated_at + ? <= ?`)
    .all(settings.publishingTimeoutMs, now) as { id: string }[]
  return eachRow(rows, settings, report, 'publishing job', ({ id }) => {
    const moved = immediate(db, () => {
      const job = queue.getJob(id)
      if (job?.state !== 'publishing' || job.updated_at + settings.publishingTimeoutMs > now)
        return false
      return transitionJob(db, id, 'publishing', 'review_ready', now, {
        errorCode: 'internal_error',
        errorDetail: `publication did not finish within ${Math.round(settings.publishingTimeoutMs / MINUTE)} minutes; back to review`,
        expiresAt: now + queue.finishedRetentionMs,
      })
    })
    if (moved) report.publishingRecovered.push(id)
  })
}

/**
 * `uploading` and `validating` jobs whose `expires_at` (the upload's abandonment time) has
 * passed. The time is checked again inside the transaction that expires the job, so an upload
 * that has just extended it is never expired.
 */
function expireAbandonedUploads(
  queue: ImportQueue,
  now: number,
  settings: Settings,
  report: ReconcileReport,
) {
  const { db } = queue
  const rows = db
    .query(
      `SELECT id FROM import_jobs WHERE state IN ('uploading', 'validating')
       AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .all(now) as { id: string }[]
  return eachRow(rows, settings, report, 'upload of job', ({ id }) => {
    const expired = immediate(db, () => {
      const job = queue.getJob(id)
      if (job?.state !== 'uploading' && job?.state !== 'validating') return false
      if (job.expires_at === null || job.expires_at > now) return false
      if (!transitionJob(db, id, job.state, 'expired', now)) return false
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
  })
}

/**
 * `failed` and `review_ready` jobs whose retention has passed: `expires_at`, which the queue
 * sets on entering either state, or, for a job that entered it without one (an upload that
 * failed), `updated_at` plus the queue's retention. Checked again inside the transaction.
 */
function expireFinishedJobs(
  queue: ImportQueue,
  now: number,
  settings: Settings,
  report: ReconcileReport,
) {
  const { db } = queue
  const due = (job: ImportJobRow) =>
    (job.expires_at ?? job.updated_at + queue.finishedRetentionMs) <= now
  const rows = db
    .query(
      `SELECT id FROM import_jobs WHERE state IN ('failed', 'review_ready')
       AND coalesce(expires_at, updated_at + ?) <= ?`,
    )
    .all(queue.finishedRetentionMs, now) as { id: string }[]
  return eachRow(rows, settings, report, 'finished job', ({ id }) => {
    const expired = immediate(db, () => {
      const job = queue.getJob(id)
      if ((job?.state !== 'failed' && job?.state !== 'review_ready') || !due(job)) return false
      return transitionJob(db, id, job.state, 'expired', now)
    })
    if (expired) {
      report.finishedExpired.push(id)
      queue.step('reconcile:finished-expired')
    }
  })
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
function releaseUnkeptFiles(
  queue: ImportQueue,
  now: number,
  settings: Settings,
  jobId: string | null = null,
): number {
  const { db } = queue
  // A terminal job releases its rows when it becomes terminal; a recent run looks only there.
  const only = jobId
    ? 'AND id = ?'
    : settings.scope === 'recent' && settings.since !== null
      ? 'AND updated_at >= ?'
      : ''
  const params = (jobId ? [now, jobId] : only ? [now, settings.since as number] : [now]) as (
    | string
    | number
  )[]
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
             WHERE state IN ${TERMINAL} AND retention = 'ephemeral' ${only})`,
        )
        .run(...params).changes +
      db
        .query(
          `UPDATE import_files SET state = 'deleted', updated_at = ?
           WHERE state = 'present' AND role NOT IN ('source', 'dependency')
             AND job_id IN (SELECT id FROM import_jobs
               WHERE state IN ${TERMINAL} AND retention = 'retain-source' ${only})`,
        )
        .run(...params).changes,
  )
}

/**
 * Where a recorded file lives, or why it names no managed path. Ids are checked here, so a
 * corrupt row is reported as such rather than throwing out of the helpers.
 */
function recordedPath(root: string, file: ImportFileRow): { path: string } | { corrupt: string } {
  if (!IMPORT_ID.test(file.job_id) || !IMPORT_ID.test(file.id))
    return { corrupt: 'its job or file id is not a server id' }
  if (file.role === 'source' || file.role === 'dependency')
    return { path: sourcePath(root, file.job_id, file.id) }
  if (!file.attempt_id || !IMPORT_ID.test(file.attempt_id))
    return { corrupt: 'its attempt id is missing or not a server id' }
  const prefix = `attempts/${file.attempt_id}/`
  if (!file.manifest_path?.startsWith(prefix))
    return { corrupt: 'its path does not belong to its attempt' }
  const rest = file.manifest_path.slice(prefix.length).split('/')
  if (rest.some((p) => p === '' || p === '.' || p === '..' || p.includes('\0')))
    return { corrupt: 'its path is not normalised' }
  return { path: `${attemptDir(root, file.job_id, file.attempt_id)}/${rest.join('/')}` }
}

/** States whose recorded files are checked: those where a missing file changes the outcome. */
const ACTIONABLE = `('queued', 'failed', 'review_ready')`
const CHECKED_STATES: ReadonlySet<JobState> = new Set([
  'queued',
  'failed',
  'review_ready',
  'published',
  'cancelled',
  'expired',
])

async function checkRecordedFiles(
  queue: ImportQueue,
  now: number,
  settings: Settings,
  report: ReconcileReport,
) {
  const { db, root } = queue
  // Running jobs are the worker's (its staging step verifies every byte). A full run also checks
  // what terminal jobs keep, to keep their record honest; a recent run only the jobs where a
  // missing file changes something.
  const states =
    settings.scope === 'full' ? `${TERMINAL.slice(0, -1)}, ${ACTIONABLE.slice(1)}` : ACTIONABLE
  const files = db
    .query(
      `SELECT f.* FROM import_files f JOIN import_jobs j ON j.id = f.job_id
       WHERE f.state = 'present' AND j.state IN ${states}`,
    )
    .all() as ImportFileRow[]
  const byJob = new Map<string, { file: ImportFileRow; corrupt: string | null }[]>()
  await eachRow(files, settings, report, 'file', (file) => {
    const where = recordedPath(root, file)
    if ('corrupt' in where) {
      byJob.set(file.job_id, [...(byJob.get(file.job_id) ?? []), { file, corrupt: where.corrupt }])
      return
    }
    // Unreadable is not missing: an error here is reported by eachRow and the row left alone.
    const stats = managedFileStats(root, where.path)
    if (stats && (file.bytes === null || stats.size === file.bytes)) return
    byJob.set(file.job_id, [...(byJob.get(file.job_id) ?? []), { file, corrupt: null }])
  })
  const jobs = [...byJob].map(([id, bad]) => ({ id, bad }))
  await eachRow(jobs, settings, report, 'files of job', ({ id: jobId, bad }) => {
    // One transaction marks the rows and fails the job, so no crash can separate the two. The
    // job is read again inside it: if a claim or an upload took it meanwhile, it is left alone.
    const outcome = immediate(db, () => {
      const job = queue.getJob(jobId)
      if (!job || !CHECKED_STATES.has(job.state)) return null
      const mark = db.query(
        `UPDATE import_files SET state = 'deleted', updated_at = ? WHERE id = ? AND state = 'present'`,
      )
      const marked = bad.filter(({ file }) => mark.run(now, file.id).changes === 1)
      const corrupt = marked.filter((b) => b.corrupt)
      const detail = corrupt.length
        ? `${corrupt.length} file row(s) corrupt: ${corrupt.map((b) => `${b.file.id} (${b.corrupt})`).join(', ')}`
        : `${marked.length} recorded file(s) missing or changed on disk: ${marked
            .map(({ file }) => `${file.role} ${file.id}`)
            .join(', ')}`
      const failed =
        marked.length > 0 &&
        (job.state === 'queued' || job.state === 'review_ready') &&
        transitionJob(db, jobId, job.state, 'failed', now, {
          errorCode: corrupt.length ? 'internal_error' : 'manifest_mismatch',
          errorDetail: boundDetail(detail),
          expiresAt: now + queue.finishedRetentionMs,
        })
      return { marked, failed }
    })
    if (!outcome?.marked.length) return
    for (const { file, corrupt } of outcome.marked)
      (corrupt ? report.corruptFiles : report.missingFiles).push(file.id)
    if (outcome.failed) report.jobsFailedForMissingFiles.push(jobId)
    queue.step('reconcile:file-missing')
  })
}

// ---------------------------------------------------------------- files

async function sweep(
  queue: ImportQueue,
  now: number,
  settings: Settings,
  tally: RemovalTally,
  report: ReconcileReport,
) {
  const { db, root } = queue
  if (settings.scope === 'recent') {
    const jobs = db
      .query(
        `SELECT * FROM import_jobs WHERE state IN ('queued', 'running', 'failed', 'review_ready')
         OR (state IN ${TERMINAL} AND updated_at >= ?)`,
      )
      .all(settings.since as number) as ImportJobRow[]
    await eachRow(jobs, settings, report, 'sweep of job', (job) =>
      sweepJobReportingErrors(queue, job, now, settings, tally),
    )
    return
  }
  const names = readdirSync(root)
    .sort()
    .map((id) => ({ id }))
  await eachRow(names, settings, report, 'sweep of', ({ id: name }) => {
    if (TOMBSTONE.test(name)) {
      removeManaged(root, `${root}/${name}`, tally)
      return
    }
    if (!IMPORT_ID.test(name)) {
      report.unknownEntries.push(name)
      return
    }
    const job = queue.getJob(name)
    if (job) {
      sweepJobReportingErrors(queue, job, now, settings, tally)
      return
    }
    // No job row: an orphan, unless a writer is between creating the directory and its row.
    const stats = lstatOrNull(jobDir(root, name))
    if (stats && stats.mtimeMs + settings.orphanGraceMs <= now)
      removeManaged(root, jobDir(root, name), tally)
  })
}

/** One unreadable entry or corrupt row must not stop housekeeping for every other job. */
function sweepJobReportingErrors(
  queue: ImportQueue,
  job: ImportJobRow,
  now: number,
  settings: Settings,
  tally: RemovalTally,
) {
  try {
    sweepJob(queue, job, now, settings, tally)
  } catch (error) {
    tally.errors.push(`job ${job.id}: ${message(error)}`)
  }
}

/**
 * Brings one job's directory to what its rows keep: the files recorded `present` (retention has
 * already marked the rest `deleted`), plus the whole directory of any attempt that may still have
 * a live process. Everything else under the job directory goes: staging leftovers, unrecorded
 * attempt files, finished attempts with nothing recorded, tombstones a crash left, and anything
 * planted there.
 *
 * Each directory is judged from rows read when it is visited: the claim commits an attempt's row
 * before its directory exists, and `complete` commits an attempt's files together with its end,
 * so neither a concurrent claim nor a concurrent completion can lose a directory or a file. A
 * directory is removed "if empty" only with `rmdir`, so one that a claim has just filled stays.
 */
function sweepJob(
  queue: ImportQueue,
  job: ImportJobRow,
  now: number,
  settings: Settings,
  tally: RemovalTally,
) {
  if (HANDS_OFF.has(job.state) || !IMPORT_ID.test(job.id)) return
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
  removeIfEmpty(root, dir, tally)
}

function sweepAttempts(
  queue: ImportQueue,
  job: ImportJobRow,
  dir: string,
  now: number,
  settings: Settings,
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
  removeIfEmpty(root, dir, tally)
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
    const where = recordedPath(queue.root, row)
    if ('path' in where) paths.add(where.path)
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

import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type { FailureCode } from '@pascal-app/core/import-contract'
import type { SqliteDatabase } from '../../storage/sqlite-driver'
import {
  type AttemptState,
  type FileRole,
  type FileState,
  importsRoot,
  type JobState,
  openImportDatabase,
  transitionJob,
} from '../contract'
import { immediate } from './database'
import {
  attemptBudgetBytes,
  DEFAULT_DISK_RESERVATION,
  type DiskReservation,
  volumeFreeBytes,
} from './disk'
import { boundDetail, type ReconcileOptions, type ReconcileReport, reconcile } from './housekeeping'

export const DEFAULT_MAX_ATTEMPTS = 3
export const DEFAULT_MAX_RUNNING = 1
const HOUR = 60 * 60 * 1000
/** How long a `failed` or `review_ready` job is kept before retention expires it. */
export const DEFAULT_FINISHED_RETENTION_MS = 24 * HOUR
/** How many of the longest-waiting jobs a claim considers when the oldest does not fit on disk. */
const CLAIM_CANDIDATES = 50

/**
 * Named points between the queue's steps. Production code passes no hook; the crash tests pass
 * one that kills the process at a chosen point, so every transition is tested against a real
 * process death rather than an exception, and the swap test uses `reconcile:removal-verified`.
 */
export type ImportStep =
  | 'claim:in-transaction'
  | 'claim:committed'
  | 'complete:in-transaction'
  | 'complete:committed'
  | 'cancel:committed'
  | 'prepare:directories'
  | 'prepare:request-written'
  | 'attempt:running'
  | 'attempt:result-collected'
  | 'attempt:pruned'
  | 'reconcile:lease-released'
  | 'reconcile:upload-expired'
  | 'reconcile:finished-expired'
  | 'reconcile:file-missing'
  | 'reconcile:removing'
  | 'reconcile:removal-verified'
  | 'publish:claimed'
  | 'publish:listed'
  | 'publish:committed'

export interface ImportQueueOptions {
  databasePath: string
  /** Managed storage; defaults to `importsRoot(databasePath)`. */
  root?: string
  now?: () => number
  /** Attempts a job may make, counting the first; retries and lease expiries stop there. */
  maxAttempts?: number
  /** Attempts running at once across every process sharing the database. */
  maxRunning?: number
  /** Retention of `failed` and `review_ready` jobs, written to `expires_at` on entering them. */
  finishedRetentionMs?: number
  reservation?: Partial<DiskReservation>
  /** Free bytes on the managed volume; injectable so tests can simulate a full disk. */
  freeBytes?: (path: string) => number
  /** Test seam: called at each named step, and with the directory for `removal-verified`. */
  onStep?: (step: ImportStep, detail?: string) => void
}

export interface ImportJobRow {
  id: string
  state: JobState
  version: number
  principal: 'admin' | 'scene-token'
  profile: string
  retention: 'ephemeral' | 'retain-source' | 'retain-all'
  manifest_sha256: string | null
  attempt_count: number
  lease_owner: string | null
  lease_expires_at: number | null
  error_code: string | null
  error_detail: string | null
  published_item_id: string | null
  created_at: number
  updated_at: number
  expires_at: number | null
}

export interface ImportFileRow {
  id: string
  job_id: string
  attempt_id: string | null
  role: FileRole
  manifest_path: string | null
  bytes: number | null
  sha256: string | null
  state: FileState
  created_at: number
  updated_at: number
}

export interface ImportAttemptRow {
  id: string
  job_id: string
  number: number
  state: AttemptState
  route: string | null
  worker: string | null
  started_at: number | null
  finished_at: number | null
  failure_code: string | null
  report_sha256: string | null
  created_at: number
}

/**
 * The fencing token a claim hands out. Every later write for this attempt names it, and is
 * refused unless the job is still `running` at this `version` under this owner with an unexpired
 * lease, and this attempt is still the live one.
 */
export interface Lease {
  readonly jobId: string
  readonly attemptId: string
  readonly attemptNumber: number
  readonly workerId: string
  readonly version: number
  readonly leaseMs: number
  readonly expiresAt: number
}

export type ClaimResult =
  | { kind: 'claimed'; lease: Lease }
  | { kind: 'empty' }
  /** The global slot is taken: `maxRunning` attempts hold live leases. */
  | { kind: 'busy'; running: number }
  /**
   * No queued job fits on the volume with its attempt budget and the reserve; every job stays
   * queued. The numbers are the longest-waiting job's.
   */
  | { kind: 'disk_short'; jobId: string; neededBytes: number; freeBytes: number }

export type FenceRefusal = 'lost' | 'cancelled'

/** A file an attempt produced, relative to its attempt directory (`output/…`, `logs/…`). */
export interface RecordedFile {
  role: Extract<FileRole, 'output' | 'preview' | 'report' | 'log'>
  relativePath: string
  bytes: number
  sha256: string
}

export type AttemptOutcome = (
  | {
      status: 'review_ready'
      route: string | null
      reportSha256: string | null
      files: readonly RecordedFile[]
    }
  | {
      status: 'failed'
      code: FailureCode
      detail: string
      route?: string | null
      reportSha256?: string | null
      files?: readonly RecordedFile[]
    }
) & {
  /**
   * False when the converter's process tree could not be confirmed gone (a kill that failed).
   * The attempt is then not recorded as ended, so housekeeping keeps its directory for the
   * abandoned-attempt grace period instead of removing it under a possible writer.
   */
  processEnded?: boolean
}

export interface CancelSignal {
  jobId: string
  attemptId: string
}

const WORKER_ID = /^[A-Za-z0-9._:-]{1,128}$/
/**
 * `result.json`, the server's `review.json`, or a file below `output/`, `logs/` or the server's
 * `previews/`, with no empty, `.` or `..` component.
 */
export function isRecordablePath(relativePath: string): boolean {
  if (relativePath === 'result.json' || relativePath === 'review.json') return true
  const parts = relativePath.split('/')
  return (
    parts.length >= 2 &&
    (parts[0] === 'output' || parts[0] === 'logs' || parts[0] === 'previews') &&
    parts.every(
      (p) => p !== '' && p !== '.' && p !== '..' && !p.includes('\0') && !p.includes('\\'),
    )
  )
}

export const newImportId = () => randomBytes(16).toString('hex')

/** `attempts/<attempt>/<relative>`: where an attempt's file lives, relative to the job directory. */
export const attemptFileKey = (attemptId: string, relativePath: string) =>
  `attempts/${attemptId}/${relativePath}`

/**
 * The durable import queue over the shared SQLite database. Every write is one short
 * `BEGIN IMMEDIATE` transaction; nothing waits on a file, a process or the network while one is
 * open. State changes go through the contract's `transitionJob`, which also clears the lease on
 * leaving `running` and `expires_at` where it means nothing.
 */
export class ImportQueue {
  readonly root: string
  readonly maxAttempts: number
  readonly maxRunning: number
  readonly finishedRetentionMs: number
  readonly reservation: DiskReservation
  private readonly freeBytes: (path: string) => number
  private readonly cancelListeners = new Set<(signal: CancelSignal) => void>()

  private constructor(
    readonly db: SqliteDatabase,
    private readonly options: ImportQueueOptions,
  ) {
    this.root = options.root ?? importsRoot(options.databasePath)
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    this.maxRunning = options.maxRunning ?? DEFAULT_MAX_RUNNING
    this.finishedRetentionMs = options.finishedRetentionMs ?? DEFAULT_FINISHED_RETENTION_MS
    this.reservation = { ...DEFAULT_DISK_RESERVATION, ...options.reservation }
    this.freeBytes = options.freeBytes ?? volumeFreeBytes
    if (!(this.maxAttempts >= 1 && this.maxRunning >= 1))
      throw new Error('maxAttempts and maxRunning must be at least 1')
  }

  static async open(options: ImportQueueOptions): Promise<ImportQueue> {
    const db = await openImportDatabase(options.databasePath)
    const queue = new ImportQueue(db, options)
    mkdirSync(queue.root, { recursive: true, mode: 0o750 })
    return queue
  }

  close(): void {
    this.db.close()
  }

  now(): number {
    return this.options.now?.() ?? Date.now()
  }

  step(step: ImportStep, detail?: string): void {
    this.options.onStep?.(step, detail)
  }

  // ------------------------------------------------------------ reads

  getJob(jobId: string): ImportJobRow | null {
    return (
      (this.db.query('SELECT * FROM import_jobs WHERE id = ?').get(jobId) as ImportJobRow) ?? null
    )
  }

  listFiles(jobId: string): ImportFileRow[] {
    return this.db
      .query('SELECT * FROM import_files WHERE job_id = ? ORDER BY created_at, id')
      .all(jobId) as ImportFileRow[]
  }

  listAttempts(jobId: string): ImportAttemptRow[] {
    return this.db
      .query('SELECT * FROM import_attempts WHERE job_id = ? ORDER BY number')
      .all(jobId) as ImportAttemptRow[]
  }

  getAttempt(attemptId: string): ImportAttemptRow | null {
    return (
      (this.db
        .query('SELECT * FROM import_attempts WHERE id = ?')
        .get(attemptId) as ImportAttemptRow) ?? null
    )
  }

  // ------------------------------------------------------------ claim and lease

  /**
   * Takes the job that has waited longest in `queued` and fits on the volume, moves it to
   * `running`, creates its next attempt and leases it to `workerId`. Exactly one of any number
   * of concurrent claimers, in any number of processes, gets a given job: the whole decision is
   * one IMMEDIATE transaction.
   *
   * `reserveDisk: false` is for a runner that refuses every attempt before staging anything (the
   * refusing runner): it needs no room, so no job waits on the disk to be refused.
   */
  claimNext(
    workerId: string,
    leaseMs: number,
    { reserveDisk = true }: { reserveDisk?: boolean } = {},
  ): ClaimResult {
    if (!WORKER_ID.test(workerId))
      throw new Error(`worker id ${JSON.stringify(workerId)} is not valid`)
    if (!(Number.isSafeInteger(leaseMs) && leaseMs > 0)) throw new Error('leaseMs must be positive')
    const now = this.now()
    const result = immediate(this.db, (): ClaimResult => {
      const running = (
        this.db
          .query(
            `SELECT count(*) AS n FROM import_jobs WHERE state = 'running' AND lease_expires_at > ?`,
          )
          .get(now) as { n: number }
      ).n
      if (running >= this.maxRunning) return { kind: 'busy', running }
      const candidates = this.db
        .query(
          `SELECT j.id, j.attempt_count, coalesce((SELECT sum(f.bytes) FROM import_files f
             WHERE f.job_id = j.id AND f.role IN ('source', 'dependency') AND f.state = 'present'), 0)
             AS source_bytes
           FROM import_jobs j WHERE j.state = 'queued' AND j.attempt_count < ?
           ORDER BY j.updated_at, j.id LIMIT ?`,
        )
        .all(this.maxAttempts, CLAIM_CANDIDATES) as {
        id: string
        attempt_count: number
        source_bytes: number
      }[]
      if (!candidates.length) return { kind: 'empty' }
      let job = candidates[0]!
      if (reserveDisk) {
        const freeBytes = this.freeBytes(this.root)
        const need = (c: (typeof candidates)[number]) =>
          c.source_bytes +
          (running + 1) * attemptBudgetBytes(this.reservation) +
          this.reservation.reserveBytes
        const fits = candidates.find((c) => need(c) <= freeBytes)
        if (!fits) return { kind: 'disk_short', jobId: job.id, neededBytes: need(job), freeBytes }
        job = fits
      }

      const attemptNumber = job.attempt_count + 1
      const expiresAt = now + leaseMs
      const moved = transitionJob(this.db, job.id, 'queued', 'running', now, {
        attemptCount: attemptNumber,
        leaseOwner: workerId,
        leaseExpiresAt: expiresAt,
        errorCode: null,
        errorDetail: null,
      })
      if (!moved) return { kind: 'empty' }
      const attemptId = newImportId()
      this.db
        .query(
          `INSERT INTO import_attempts (id, job_id, number, state, worker, created_at)
           VALUES (?, ?, ?, 'leased', ?, ?)`,
        )
        .run(attemptId, job.id, attemptNumber, workerId, now)
      const { version } = this.db
        .query('SELECT version FROM import_jobs WHERE id = ?')
        .get(job.id) as { version: number }
      this.step('claim:in-transaction')
      return {
        kind: 'claimed',
        lease: { jobId: job.id, attemptId, attemptNumber, workerId, version, leaseMs, expiresAt },
      }
    })
    if (result.kind === 'claimed') this.step('claim:committed')
    return result
  }

  /** Extends the lease by its original length, only while `lease` is still the live one. */
  heartbeat(lease: Lease): { ok: true; expiresAt: number } | { ok: false; reason: FenceRefusal } {
    const now = this.now()
    const expiresAt = now + lease.leaseMs
    const { changes } = this.db
      .query(
        `UPDATE import_jobs SET lease_expires_at = ?
         WHERE id = ? AND state = 'running' AND version = ? AND lease_owner = ?
           AND lease_expires_at > ?
           AND EXISTS (SELECT 1 FROM import_attempts a WHERE a.id = ? AND a.job_id = import_jobs.id
                       AND a.state IN ('leased', 'running'))`,
      )
      .run(expiresAt, lease.jobId, lease.version, lease.workerId, now, lease.attemptId)
    if (changes === 1) return { ok: true, expiresAt }
    return { ok: false, reason: this.refusal(lease) }
  }

  /**
   * Whether `lease` is still the live one: the job `running` at its version, under its owner,
   * unexpired, with its attempt live. The supervisor asks again right before it starts anything.
   */
  leaseIsLive(lease: Lease): boolean {
    return this.isLive(lease, this.now())
  }

  /** Records that the converter process has started (attempt `leased → running`). */
  markRunning(lease: Lease): boolean {
    const now = this.now()
    return immediate(this.db, () => {
      if (!this.isLive(lease, now)) return false
      this.db
        .query(
          `UPDATE import_attempts SET state = 'running', started_at = ? WHERE id = ? AND state = 'leased'`,
        )
        .run(now, lease.attemptId)
      return true
    })
  }

  /**
   * Ends the attempt: `running → review_ready` with its files recorded, or `running → failed`
   * with a converter-contract failure code; either way `expires_at` is set for retention. A
   * worker that has lost its lease, or whose job was cancelled, is refused and changes nothing.
   */
  complete(
    lease: Lease,
    outcome: AttemptOutcome,
  ): { ok: true } | { ok: false; reason: FenceRefusal } {
    for (const file of outcome.files ?? []) {
      if (!isRecordablePath(file.relativePath))
        throw new Error(`recorded file path ${JSON.stringify(file.relativePath)} is not valid`)
    }
    const now = this.now()
    const result = immediate(this.db, (): { ok: true } | { ok: false; reason: FenceRefusal } => {
      if (!this.isLive(lease, now)) return { ok: false, reason: this.refusal(lease) }
      const failure = outcome.status === 'failed' ? outcome : null
      const moved = transitionJob(
        this.db,
        lease.jobId,
        'running',
        failure ? 'failed' : 'review_ready',
        now,
        {
          errorCode: failure?.code ?? null,
          errorDetail: failure ? boundDetail(failure.detail) : null,
          expiresAt: now + this.finishedRetentionMs,
        },
      )
      if (!moved) return { ok: false, reason: this.refusal(lease) }
      this.db
        .query(
          `UPDATE import_attempts SET state = ?, finished_at = ?, failure_code = ?, route = ?,
             report_sha256 = ? WHERE id = ?`,
        )
        .run(
          failure ? 'failed' : 'succeeded',
          outcome.processEnded === false ? null : now,
          failure?.code ?? null,
          outcome.route ?? null,
          outcome.reportSha256 ?? null,
          lease.attemptId,
        )
      const insert = this.db.query(
        `INSERT INTO import_files (id, job_id, attempt_id, role, manifest_path, bytes, sha256, state,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'present', ?, ?)`,
      )
      for (const file of outcome.files ?? [])
        insert.run(
          newImportId(),
          lease.jobId,
          lease.attemptId,
          file.role,
          attemptFileKey(lease.attemptId, file.relativePath),
          file.bytes,
          file.sha256,
          now,
          now,
        )
      this.step('complete:in-transaction')
      return { ok: true }
    })
    if (result.ok) this.step('complete:committed')
    return result
  }

  /**
   * Records that an attempt's process is confirmed gone (after a cancel or a lost lease). Until
   * then housekeeping leaves its directory alone for the abandoned-attempt grace period.
   */
  confirmEnded(attemptId: string): void {
    this.db
      .query(
        `UPDATE import_attempts SET finished_at = ?
         WHERE id = ? AND finished_at IS NULL AND state IN ('failed', 'cancelled')`,
      )
      .run(this.now(), attemptId)
  }

  // ------------------------------------------------------------ retry and cancel

  /**
   * `failed` or `review_ready` back to `queued` for a new attempt, up to `maxAttempts`. Only a
   * job that passed the upload's handoff (a manifest hash) and has run at least once can be
   * retried, so an upload that failed before the handoff never reaches the queue this way.
   */
  retry(jobId: string):
    | { ok: true }
    | {
        ok: false
        reason: 'not_found' | 'not_retryable' | 'attempt_limit'
        state?: JobState
      } {
    const now = this.now()
    return immediate(this.db, () => {
      const job = this.getJob(jobId)
      if (!job) return { ok: false, reason: 'not_found' } as const
      if (
        (job.state !== 'failed' && job.state !== 'review_ready') ||
        !job.manifest_sha256 ||
        job.attempt_count < 1
      )
        return { ok: false, reason: 'not_retryable', state: job.state } as const
      if (job.attempt_count >= this.maxAttempts)
        return { ok: false, reason: 'attempt_limit', state: job.state } as const
      if (
        !transitionJob(this.db, jobId, job.state, 'queued', now, {
          errorCode: null,
          errorDetail: null,
        })
      )
        return { ok: false, reason: 'not_retryable', state: job.state } as const
      return { ok: true } as const
    })
  }

  /**
   * Cancels a job the queue holds (`queued`, `running` or `review_ready`). A running attempt is
   * marked `cancelled` in the same transaction, and every in-process listener (the supervisor)
   * is told at once; a supervisor in another process learns it from its next refused heartbeat.
   */
  cancel(jobId: string):
    | { ok: true; from: JobState }
    | {
        ok: false
        reason: 'not_found' | 'not_cancellable'
        state?: JobState
      } {
    const now = this.now()
    const result = immediate(this.db, () => {
      const job = this.getJob(jobId)
      if (!job) return { ok: false, reason: 'not_found' } as const
      if (job.state !== 'queued' && job.state !== 'running' && job.state !== 'review_ready')
        return { ok: false, reason: 'not_cancellable', state: job.state } as const
      if (!transitionJob(this.db, jobId, job.state, 'cancelled', now))
        return { ok: false, reason: 'not_cancellable', state: job.state } as const
      let attemptId: string | null = null
      if (job.state === 'running') {
        const live = this.db
          .query(
            `SELECT id FROM import_attempts WHERE job_id = ? AND state IN ('leased', 'running')`,
          )
          .all(jobId) as { id: string }[]
        this.db
          .query(
            `UPDATE import_attempts SET state = 'cancelled', failure_code = 'cancelled'
             WHERE job_id = ? AND state IN ('leased', 'running')`,
          )
          .run(jobId)
        attemptId = live[0]?.id ?? null
      }
      return { ok: true, from: job.state, attemptId } as const
    })
    if (!result.ok) return result
    this.step('cancel:committed')
    if (result.attemptId)
      for (const listener of this.cancelListeners) listener({ jobId, attemptId: result.attemptId })
    return { ok: true, from: result.from }
  }

  /** In-process cancellation signal for the supervisor. Returns the unsubscribe function. */
  onCancel(listener: (signal: CancelSignal) => void): () => void {
    this.cancelListeners.add(listener)
    return () => this.cancelListeners.delete(listener)
  }

  // ------------------------------------------------------------ housekeeping

  /** Start-up and periodic recovery plus retention; see `housekeeping.ts`. Idempotent. */
  reconcile(now: number = this.now(), options: ReconcileOptions = {}): Promise<ReconcileReport> {
    return reconcile(this, now, options)
  }

  // ------------------------------------------------------------ fencing

  private isLive(lease: Lease, now: number): boolean {
    return Boolean(
      this.db
        .query(
          `SELECT 1 FROM import_jobs j JOIN import_attempts a ON a.job_id = j.id
           WHERE j.id = ? AND j.state = 'running' AND j.version = ? AND j.lease_owner = ?
             AND j.lease_expires_at > ? AND a.id = ? AND a.state IN ('leased', 'running')`,
        )
        .get(lease.jobId, lease.version, lease.workerId, now, lease.attemptId),
    )
  }

  private refusal(lease: Lease): FenceRefusal {
    const attempt = this.getAttempt(lease.attemptId)
    return attempt?.state === 'cancelled' ? 'cancelled' : 'lost'
  }
}

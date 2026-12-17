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
  transitionJob,
} from '../contract'
import { immediate, openImportDatabase } from './database'
import {
  attemptBudgetBytes,
  DEFAULT_DISK_RESERVATION,
  type DiskReservation,
  volumeFreeBytes,
} from './disk'
import { boundDetail, type ReconcileOptions, type ReconcileReport, reconcile } from './housekeeping'

export const DEFAULT_MAX_ATTEMPTS = 3
export const DEFAULT_MAX_RUNNING = 1

/**
 * Named points between the queue's steps. Production code passes no hook; the crash tests pass
 * one that kills the process at a chosen point, so every transition is tested against a real
 * process death rather than an exception.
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

export interface ImportQueueOptions {
  databasePath: string
  /** Managed storage; defaults to `importsRoot(databasePath)`. */
  root?: string
  now?: () => number
  /** Attempts a job may make, counting the first; retries and lease expiries stop there. */
  maxAttempts?: number
  /** Attempts running at once across every process sharing the database. */
  maxRunning?: number
  reservation?: Partial<DiskReservation>
  /** Free bytes on the managed volume; injectable so tests can simulate a full disk. */
  freeBytes?: (path: string) => number
  onStep?: (step: ImportStep) => void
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
  /** The oldest queued job stays queued: the volume cannot hold its attempt plus the reserve. */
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
/** `result.json`, or a file below `output/` or `logs/`, with no empty, `.` or `..` component. */
export function isRecordablePath(relativePath: string): boolean {
  if (relativePath === 'result.json') return true
  const parts = relativePath.split('/')
  return (
    parts.length >= 2 &&
    (parts[0] === 'output' || parts[0] === 'logs') &&
    parts.every(
      (p) => p !== '' && p !== '.' && p !== '..' && !p.includes('\0') && !p.includes('\\'),
    )
  )
}

export const newImportId = () => randomBytes(16).toString('hex')

/** `attempts/<attempt>/<relative>`: unique per attempt, so two attempts never collide in the
 *  `(job_id, role, manifest_path)` key. */
export const attemptFileKey = (attemptId: string, relativePath: string) =>
  `attempts/${attemptId}/${relativePath}`

/**
 * The durable import queue over the shared SQLite database. Every write is one short
 * `BEGIN IMMEDIATE` transaction; nothing waits on a file, a process or the network while one is
 * open. State changes go through the contract's `transitionJob`.
 */
export class ImportQueue {
  readonly root: string
  readonly maxAttempts: number
  readonly maxRunning: number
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

  step(step: ImportStep): void {
    this.options.onStep?.(step)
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
   * Takes the job that has waited longest in `queued`, moves it to `running`, creates its next
   * attempt and leases it to `workerId`. Exactly one of any number of concurrent claimers, in
   * any number of processes, gets a given job: the whole decision is one IMMEDIATE transaction.
   */
  claimNext(workerId: string, leaseMs: number): ClaimResult {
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
      const job = this.db
        .query(
          `SELECT * FROM import_jobs WHERE state = 'queued' AND attempt_count < ?
           ORDER BY updated_at, id LIMIT 1`,
        )
        .get(this.maxAttempts) as ImportJobRow | null
      if (!job) return { kind: 'empty' }

      const sourceBytes = (
        this.db
          .query(
            `SELECT coalesce(sum(bytes), 0) AS n FROM import_files
             WHERE job_id = ? AND role IN ('source', 'dependency') AND state = 'present'`,
          )
          .get(job.id) as { n: number }
      ).n
      const neededBytes =
        sourceBytes +
        (running + 1) * attemptBudgetBytes(this.reservation) +
        this.reservation.reserveBytes
      const freeBytes = this.freeBytes(this.root)
      if (freeBytes < neededBytes)
        return { kind: 'disk_short', jobId: job.id, neededBytes, freeBytes }

      if (!transitionJob(this.db, job.id, 'queued', 'running', now)) return { kind: 'empty' }
      const attemptId = newImportId()
      const attemptNumber = job.attempt_count + 1
      const expiresAt = now + leaseMs
      this.db
        .query(
          `INSERT INTO import_attempts (id, job_id, number, state, worker, created_at)
           VALUES (?, ?, ?, 'leased', ?, ?)`,
        )
        .run(attemptId, job.id, attemptNumber, workerId, now)
      this.db
        .query(
          `UPDATE import_jobs SET attempt_count = ?, lease_owner = ?, lease_expires_at = ?,
             error_code = NULL, error_detail = NULL
           WHERE id = ?`,
        )
        .run(attemptNumber, workerId, expiresAt, job.id)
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
   * with a converter-contract failure code. A worker that has lost its lease, or whose job was
   * cancelled, is refused and changes nothing.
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
      const to = outcome.status === 'review_ready' ? 'review_ready' : 'failed'
      if (!transitionJob(this.db, lease.jobId, 'running', to, now))
        return { ok: false, reason: this.refusal(lease) }
      const failure = outcome.status === 'failed' ? outcome : null
      this.db
        .query(
          `UPDATE import_jobs SET lease_owner = NULL, lease_expires_at = NULL, error_code = ?,
             error_detail = ? WHERE id = ?`,
        )
        .run(failure?.code ?? null, failure ? boundDetail(failure.detail) : null, lease.jobId)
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

  /** `failed` or `review_ready` back to `queued` for a new attempt, up to `maxAttempts`. */
  retry(
    jobId: string,
  ):
    | { ok: true }
    | { ok: false; reason: 'not_found' | 'not_retryable' | 'attempt_limit'; state?: JobState } {
    const now = this.now()
    return immediate(this.db, () => {
      const job = this.getJob(jobId)
      if (!job) return { ok: false, reason: 'not_found' } as const
      if (job.state !== 'failed' && job.state !== 'review_ready')
        return { ok: false, reason: 'not_retryable', state: job.state } as const
      if (job.attempt_count >= this.maxAttempts)
        return { ok: false, reason: 'attempt_limit', state: job.state } as const
      if (!transitionJob(this.db, jobId, job.state, 'queued', now))
        return { ok: false, reason: 'not_retryable', state: job.state } as const
      this.db
        .query('UPDATE import_jobs SET error_code = NULL, error_detail = NULL WHERE id = ?')
        .run(jobId)
      return { ok: true } as const
    })
  }

  /**
   * Cancels a job the queue holds (`queued`, `running` or `review_ready`). A running attempt is
   * marked `cancelled` in the same transaction, and every in-process listener (the supervisor)
   * is told at once; a supervisor in another process learns it from its next refused heartbeat.
   */
  cancel(
    jobId: string,
  ):
    | { ok: true; from: JobState }
    | { ok: false; reason: 'not_found' | 'not_cancellable'; state?: JobState } {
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
        this.db
          .query('UPDATE import_jobs SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ?')
          .run(jobId)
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
  reconcile(now: number = this.now(), options: ReconcileOptions = {}): ReconcileReport {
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

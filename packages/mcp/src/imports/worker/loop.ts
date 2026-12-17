import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import type { ProcessLimits } from '@pascal-app/core/import-contract'
import {
  boundDetail,
  type ReconcileOptions,
  type ReconcileReport,
  tidyJob,
} from '../queue/housekeeping'
import type {
  AttemptOutcome,
  ClaimResult,
  FenceRefusal,
  ImportQueue,
  ImportStep,
  Lease,
} from '../queue/store'
import type { PreviewRenderer } from '../review/preview'
import type { ConverterRunner } from './runner'
import { resolveLimits, superviseAttempt } from './supervisor'

export interface ImportWorkerOptions {
  queue: ImportQueue
  runner: ConverterRunner
  /** Provenance for each request: the deployment's full Git SHA. */
  applicationGitSha: string
  workerId?: string
  /** Lease length; renewed every `heartbeatMs` while the attempt runs. Default 60 s. */
  leaseMs?: number
  /** Default a quarter of the lease. */
  heartbeatMs?: number
  /** Wait between claims when the queue is empty, busy or short of disk. Default 5 s. */
  pollMs?: number
  /** Default 60 s: a `recent` reconcile, which skips terminal jobs already tidied. */
  reconcileEveryMs?: number
  /** Default 1 h: a `full` reconcile, which also scans the whole root. The first run is full. */
  fullReconcileEveryMs?: number
  /** Each reconcile's report, e.g. for logging reclaimed bytes. */
  onReconcile?: (report: ReconcileReport) => void
  reconcile?: ReconcileOptions
  limits?: ProcessLimits
  killGraceMs?: number
  preflightTimeoutMs?: number
  /** Draws each admitted model's preview; without one, previews are recorded missing. */
  preview?: PreviewRenderer
  previewTimeoutMs?: number
  onStep?: (step: ImportStep) => void
  onError?: (error: unknown) => void
}

export type RunOnceResult =
  | Exclude<ClaimResult, { kind: 'claimed' }>
  | {
      kind: 'ran'
      lease: Lease
      outcome: AttemptOutcome
      /** False when the queue refused the outcome (`refusal` says why). */
      completed: boolean
      refusal: FenceRefusal | null
      /** What tidying the job's directory afterwards removed and reclaimed. */
      tidied: {
        removedFiles: number
        removedDirs: number
        reclaimedBytes: number
        errors: string[]
      }
    }

/** How far before the previous reconcile a `recent` one looks for changed terminal jobs. */
const RECENT_MARGIN_MS = 5 * 60_000

export const defaultWorkerId = () =>
  `${hostname()
    .replace(/[^A-Za-z0-9.-]/g, '-')
    .slice(0, 64)}:${process.pid}:${randomBytes(4).toString('hex')}`

/**
 * The worker loop: claim, supervise, complete, tidy. One attempt at a time in this process, and
 * the queue's `maxRunning` slot bounds attempts across every process sharing the database.
 *
 * The lease is renewed while the attempt runs. A cancel in this process stops the attempt at
 * once; a cancel or a lost lease seen by a refused heartbeat stops it at the next renewal. A
 * stopped attempt's process tree is killed before the loop moves on, and the attempt is then
 * recorded as ended so housekeeping may remove its directory.
 */
export class ImportWorker {
  readonly workerId: string
  private readonly leaseMs: number
  private readonly heartbeatMs: number
  private readonly pollMs: number
  private readonly reconcileEveryMs: number
  private readonly fullReconcileEveryMs: number
  private stopping = false
  private loop: Promise<void> | null = null
  private current: AbortController | null = null
  private wake: (() => void) | null = null

  constructor(private readonly options: ImportWorkerOptions) {
    resolveLimits(options.limits)
    this.workerId = options.workerId ?? defaultWorkerId()
    this.leaseMs = options.leaseMs ?? 60_000
    this.heartbeatMs = options.heartbeatMs ?? Math.max(1, Math.floor(this.leaseMs / 4))
    this.pollMs = options.pollMs ?? 5000
    this.reconcileEveryMs = options.reconcileEveryMs ?? 60_000
    this.fullReconcileEveryMs = options.fullReconcileEveryMs ?? 60 * 60_000
  }

  async runOnce(): Promise<RunOnceResult> {
    const { queue } = this.options
    const claim = queue.claimNext(this.workerId, this.leaseMs, {
      reserveDisk: this.options.runner.converts,
    })
    if (claim.kind !== 'claimed') return claim
    const { lease } = claim
    const controller = new AbortController()
    this.current = controller
    let refusal: FenceRefusal | null = null
    const stop = (reason: FenceRefusal) => {
      refusal ??= reason
      controller.abort()
    }
    const unsubscribe = queue.onCancel((signal) => {
      if (signal.attemptId === lease.attemptId) stop('cancelled')
    })
    const heartbeat = setInterval(() => {
      try {
        const renewed = queue.heartbeat(lease)
        if (!renewed.ok) stop(renewed.reason)
      } catch (error) {
        ;(this.options.onError ?? console.error)(error)
      }
    }, this.heartbeatMs)

    let outcome: AttemptOutcome
    try {
      outcome = await superviseAttempt(queue, lease, this.options.runner, controller.signal, {
        applicationGitSha: this.options.applicationGitSha,
        limits: this.options.limits,
        killGraceMs: this.options.killGraceMs,
        preflightTimeoutMs: this.options.preflightTimeoutMs,
        preview: this.options.preview,
        previewTimeoutMs: this.options.previewTimeoutMs,
        onStep: this.options.onStep,
      })
    } catch (error) {
      outcome = {
        status: 'failed',
        code: 'internal_error',
        detail: boundDetail((error as Error)?.message ?? String(error)),
      }
    } finally {
      clearInterval(heartbeat)
      unsubscribe()
      this.current = null
    }

    const empty = { removedFiles: 0, removedDirs: 0, reclaimedBytes: 0, errors: [] }
    // A shutdown leaves the job to its lease: the next reconcile requeues it.
    if (this.stopping && !refusal)
      return { kind: 'ran', lease, outcome, completed: false, refusal: null, tidied: empty }
    const done = refusal ? ({ ok: false, reason: refusal } as const) : this.record(lease, outcome)
    // Only a confirmed stop lets housekeeping remove the attempt's directory straight away.
    if (!done.ok && outcome.processEnded !== false) queue.confirmEnded(lease.attemptId)
    const { removedFiles, removedDirs, reclaimedBytes, errors } = tidyJob(
      queue,
      lease.jobId,
      queue.now(),
      this.options.reconcile,
    )
    this.options.onStep?.('attempt:pruned')
    return {
      kind: 'ran',
      lease,
      outcome,
      completed: done.ok,
      refusal: done.ok ? null : done.reason,
      tidied: { removedFiles, removedDirs, reclaimedBytes, errors },
    }
  }

  /**
   * Records the outcome. Should recording it fail (a row the database refuses), the attempt is
   * still ended, as `internal_error` with no files, rather than left for its lease to run out.
   */
  private record(lease: Lease, outcome: AttemptOutcome) {
    const { queue } = this.options
    try {
      return queue.complete(lease, outcome)
    } catch (error) {
      ;(this.options.onError ?? console.error)(error)
      return queue.complete(lease, {
        status: 'failed',
        code: 'internal_error',
        detail: boundDetail(
          `the outcome could not be recorded: ${(error as Error)?.message ?? String(error)}`,
        ),
        processEnded: outcome.processEnded,
      })
    }
  }

  /** Reconciles once, then claims and runs attempts until `stop()`. */
  start(): void {
    if (this.loop) return
    this.stopping = false
    this.loop = this.run()
  }

  /** Stops claiming, stops the running attempt's process tree, and waits for the loop to end. */
  async stop(): Promise<void> {
    this.stopping = true
    this.current?.abort()
    this.wake?.()
    await this.loop
    this.loop = null
  }

  private async run(): Promise<void> {
    const { queue } = this.options
    const report = (error: unknown) => (this.options.onError ?? console.error)(error)
    let lastReconcile = Number.NEGATIVE_INFINITY
    let lastFull = Number.NEGATIVE_INFINITY
    let previousStart: number | null = null
    while (!this.stopping) {
      // Reconcile and claim fail independently: a reconcile that throws, or reports errors,
      // never stops the loop from taking work, and the next run still happens.
      const now = queue.now()
      // A clock that stepped back counts as due, so a step never stops housekeeping.
      if (now - lastReconcile >= this.reconcileEveryMs || now < lastReconcile) {
        const full = now - lastFull >= this.fullReconcileEveryMs || now < lastFull
        try {
          const result = await queue.reconcile(now, {
            ...this.options.reconcile,
            scope: full ? 'full' : 'recent',
            // Terminal jobs that changed since a little before the previous run; the minimum
            // covers a clock that stepped back in between.
            since:
              previousStart === null ? undefined : Math.min(previousStart, now) - RECENT_MARGIN_MS,
          })
          this.options.onReconcile?.(result)
          if (result.errors.length)
            report(
              new Error(
                `import reconcile: ${result.errors.length} error(s): ${result.errors.slice(0, 5).join('; ')}`,
              ),
            )
        } catch (error) {
          report(error)
        }
        previousStart = now
        lastReconcile = now
        if (full) lastFull = now
      }
      // A stop during the reconcile found no wait to cut short: claim nothing more.
      if (this.stopping) break
      try {
        const result = await this.runOnce()
        if (result.kind === 'ran') continue
      } catch (error) {
        report(error)
      }
      // Checked again with no await before `wake` is set, so a stop never waits out `pollMs`.
      if (this.stopping) break
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.pollMs)
        this.wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      this.wake = null
    }
  }
}

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { JOB_TRANSITIONS } from '../contract'
import { immediate } from './database'
import { DEFAULT_DISK_RESERVATION, volumeFreeBytes } from './disk'
import type { ImportQueue, Lease } from './store'
import { insertQueuedJob, openQueue, tempDir } from './test-support/fixtures'

let dir: string
let cleanup: () => void
let clock: number
let queue: ImportQueue

beforeEach(async () => {
  ;({ dir, cleanup } = tempDir())
  clock = 1_000_000
  queue = await openQueue(join(dir, 'scenes.db'), { now: () => clock })
})

afterEach(() => {
  queue.close()
  cleanup()
})

const claimed = (result: ReturnType<ImportQueue['claimNext']>): Lease => {
  if (result.kind !== 'claimed') throw new Error(`expected a claim, got ${result.kind}`)
  return result.lease
}

const failure = { status: 'failed', code: 'internal_error', detail: 'test' } as const

describe('claim', () => {
  test('takes the oldest queued job, creates attempt 1 and leases it', async () => {
    const first = await insertQueuedJob(queue)
    clock += 1
    await insertQueuedJob(queue)
    const lease = claimed(queue.claimNext('worker-a', 30_000))
    expect(lease.jobId).toBe(first.jobId)
    expect(lease.attemptNumber).toBe(1)
    expect(lease.expiresAt).toBe(clock + 30_000)
    const job = queue.getJob(first.jobId)!
    expect(job.state).toBe('running')
    expect(job.lease_owner).toBe('worker-a')
    expect(job.attempt_count).toBe(1)
    expect(job.version).toBe(lease.version)
    expect(queue.listAttempts(first.jobId)).toMatchObject([
      { id: lease.attemptId, number: 1, state: 'leased', worker: 'worker-a' },
    ])
  })

  test('reports an empty queue', () => {
    expect(queue.claimNext('worker-a', 30_000)).toEqual({ kind: 'empty' })
  })

  test('one slot across the database: a second claim waits while a lease is live', async () => {
    await insertQueuedJob(queue)
    await insertQueuedJob(queue)
    const lease = claimed(queue.claimNext('worker-a', 30_000))
    expect(queue.claimNext('worker-b', 30_000)).toEqual({ kind: 'busy', running: 1 })
    expect(queue.complete(lease, failure)).toEqual({ ok: true })
    expect(queue.claimNext('worker-b', 30_000).kind).toBe('claimed')
  })

  test('refuses invalid worker ids and lease lengths', () => {
    expect(() => queue.claimNext('bad worker id', 1000)).toThrow()
    expect(() => queue.claimNext('w', 0)).toThrow()
  })
})

describe('disk reservation', () => {
  test('a job stays queued while the volume is short of source + attempt budget + reserve', async () => {
    let free = 0
    const short = await openQueue(join(dir, 'scenes.db'), {
      now: () => clock,
      freeBytes: () => free,
    })
    const { jobId } = await insertQueuedJob(short, {
      files: [{ path: 'a.blend', content: 'x'.repeat(1000) }],
    })
    const r = DEFAULT_DISK_RESERVATION
    const needed = 1000 + r.scratchBytes + r.outputBytes + r.logBytes + r.reserveBytes
    free = needed - 1
    expect(short.claimNext('worker-a', 1000)).toEqual({
      kind: 'disk_short',
      jobId,
      neededBytes: needed,
      freeBytes: needed - 1,
    })
    expect(short.getJob(jobId)!.state).toBe('queued')
    expect(short.listAttempts(jobId)).toEqual([])
    free = needed
    expect(short.claimNext('worker-a', 1000).kind).toBe('claimed')
    short.close()
  })

  test('measures the real volume', () => {
    expect(volumeFreeBytes(join(dir, 'missing', 'deeper'))).toBeGreaterThan(0)
  })
})

describe('lease fencing', () => {
  test('heartbeat extends only the live lease', async () => {
    await insertQueuedJob(queue)
    const lease = claimed(queue.claimNext('worker-a', 10_000))
    clock += 5_000
    expect(queue.heartbeat(lease)).toEqual({ ok: true, expiresAt: clock + 10_000 })
    expect(queue.heartbeat({ ...lease, workerId: 'worker-b' })).toEqual({
      ok: false,
      reason: 'lost',
    })
    expect(queue.heartbeat({ ...lease, version: lease.version + 1 })).toEqual({
      ok: false,
      reason: 'lost',
    })
  })

  test('an expired lease cannot be renewed or completed, even before reconcile runs', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const lease = claimed(queue.claimNext('worker-a', 10_000))
    clock += 10_000
    expect(queue.heartbeat(lease)).toEqual({ ok: false, reason: 'lost' })
    expect(queue.complete(lease, failure)).toEqual({ ok: false, reason: 'lost' })
    expect(queue.getJob(jobId)!.state).toBe('running')
  })

  test('a stale worker cannot heartbeat or complete after its job was requeued and re-claimed', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const stale = claimed(queue.claimNext('worker-a', 10_000))
    clock += 10_001
    expect((await queue.reconcile()).leasesRequeued).toEqual([jobId])
    // The same worker id claims again: only the attempt id and version tell the two apart.
    const fresh = claimed(queue.claimNext('worker-a', 10_000))
    expect(fresh.attemptNumber).toBe(2)
    expect(queue.heartbeat(stale)).toEqual({ ok: false, reason: 'lost' })
    expect(queue.markRunning(stale)).toBe(false)
    expect(
      queue.complete(stale, { status: 'review_ready', route: null, reportSha256: null, files: [] }),
    ).toEqual({ ok: false, reason: 'lost' })
    expect(queue.complete(fresh, failure)).toEqual({ ok: true })
    expect(queue.listAttempts(jobId).map((a) => [a.number, a.state])).toEqual([
      [1, 'failed'],
      [2, 'failed'],
    ])
    expect(queue.listFiles(jobId).filter((f) => f.attempt_id)).toEqual([])
  })
})

describe('complete', () => {
  test('success records output, report and log files under the attempt', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const lease = claimed(queue.claimNext('worker-a', 10_000))
    expect(queue.markRunning(lease)).toBe(true)
    expect(
      queue.complete(lease, {
        status: 'review_ready',
        route: 'blender',
        reportSha256: 'b'.repeat(64),
        files: [
          { role: 'output', relativePath: 'output/model.glb', bytes: 3, sha256: 'c'.repeat(64) },
          { role: 'report', relativePath: 'result.json', bytes: 2, sha256: 'b'.repeat(64) },
          { role: 'log', relativePath: 'logs/run.log', bytes: 1, sha256: 'd'.repeat(64) },
        ],
      }),
    ).toEqual({ ok: true })
    const job = queue.getJob(jobId)!
    expect(job).toMatchObject({ state: 'review_ready', lease_owner: null, error_code: null })
    expect(queue.listAttempts(jobId)[0]).toMatchObject({
      state: 'succeeded',
      route: 'blender',
      finished_at: clock,
    })
    expect(
      queue
        .listFiles(jobId)
        .filter((f) => f.attempt_id)
        .map((f) => [f.role, f.manifest_path])
        .sort(),
    ).toEqual([
      ['log', `attempts/${lease.attemptId}/logs/run.log`],
      ['output', `attempts/${lease.attemptId}/output/model.glb`],
      ['report', `attempts/${lease.attemptId}/result.json`],
    ])
  })

  test('failure records the contract failure code and a bounded detail', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const lease = claimed(queue.claimNext('worker-a', 10_000))
    queue.complete(lease, { status: 'failed', code: 'timeout', detail: 'x'.repeat(10_000) })
    const job = queue.getJob(jobId)!
    expect(job.state).toBe('failed')
    expect(job.error_code).toBe('timeout')
    expect(job.error_detail!.length).toBe(4096)
    expect(queue.listAttempts(jobId)[0]).toMatchObject({ state: 'failed', failure_code: 'timeout' })
  })

  test('refuses file paths outside output/, logs/ and result.json', async () => {
    await insertQueuedJob(queue)
    const lease = claimed(queue.claimNext('worker-a', 10_000))
    for (const relativePath of [
      '../x',
      'output/../../x',
      'scratch/a',
      'output/',
      'output/./a',
      '/etc/x',
    ])
      expect(() =>
        queue.complete(lease, {
          status: 'review_ready',
          route: null,
          reportSha256: null,
          files: [{ role: 'output', relativePath, bytes: 1, sha256: 'a'.repeat(64) }],
        }),
      ).toThrow()
    expect(queue.complete(lease, failure)).toEqual({ ok: true })
  })
})

describe('retry', () => {
  test('stops at the attempt limit', async () => {
    const { jobId } = await insertQueuedJob(queue)
    for (let attempt = 1; attempt <= 3; attempt++) {
      const lease = claimed(queue.claimNext('worker-a', 10_000))
      expect(lease.attemptNumber).toBe(attempt)
      queue.complete(lease, failure)
      const retried = queue.retry(jobId)
      if (attempt < 3) expect(retried).toEqual({ ok: true })
      else expect(retried).toEqual({ ok: false, reason: 'attempt_limit', state: 'failed' })
    }
    expect(queue.getJob(jobId)!.state).toBe('failed')
    expect(queue.claimNext('worker-a', 10_000)).toEqual({ kind: 'empty' })
  })

  test('retries a review candidate and refuses other states', async () => {
    const { jobId } = await insertQueuedJob(queue)
    expect(queue.retry(jobId)).toEqual({ ok: false, reason: 'not_retryable', state: 'queued' })
    const lease = claimed(queue.claimNext('worker-a', 10_000))
    queue.complete(lease, { status: 'review_ready', route: null, reportSha256: null, files: [] })
    expect(queue.retry(jobId)).toEqual({ ok: true })
    expect(queue.getJob(jobId)!.state).toBe('queued')
    expect(queue.retry('0'.repeat(32))).toEqual({ ok: false, reason: 'not_found' })
  })
})

describe('cancel', () => {
  test('while queued: the job is never claimed', async () => {
    const { jobId } = await insertQueuedJob(queue)
    expect(queue.cancel(jobId)).toEqual({ ok: true, from: 'queued' })
    expect(queue.getJob(jobId)!.state).toBe('cancelled')
    expect(queue.claimNext('worker-a', 10_000)).toEqual({ kind: 'empty' })
  })

  test('while running: the attempt is cancelled, the supervisor told, the worker fenced out', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const lease = claimed(queue.claimNext('worker-a', 10_000))
    const signals: unknown[] = []
    const unsubscribe = queue.onCancel((s) => signals.push(s))
    expect(queue.cancel(jobId)).toEqual({ ok: true, from: 'running' })
    unsubscribe()
    expect(signals).toEqual([{ jobId, attemptId: lease.attemptId }])
    expect(queue.getJob(jobId)).toMatchObject({ state: 'cancelled', lease_owner: null })
    expect(queue.getAttempt(lease.attemptId)).toMatchObject({
      state: 'cancelled',
      failure_code: 'cancelled',
      finished_at: null,
    })
    expect(queue.heartbeat(lease)).toEqual({ ok: false, reason: 'cancelled' })
    expect(queue.complete(lease, failure)).toEqual({ ok: false, reason: 'cancelled' })
    queue.confirmEnded(lease.attemptId)
    expect(queue.getAttempt(lease.attemptId)!.finished_at).toBe(clock)
  })

  test('refuses terminal and upload-owned states', async () => {
    const { jobId } = await insertQueuedJob(queue)
    queue.cancel(jobId)
    expect(queue.cancel(jobId)).toEqual({
      ok: false,
      reason: 'not_cancellable',
      state: 'cancelled',
    })
    expect(queue.cancel('0'.repeat(32))).toEqual({ ok: false, reason: 'not_found' })
  })
})

describe('transactions', () => {
  test('a transaction body must be synchronous', () => {
    expect(() => immediate(queue.db, () => Promise.resolve(1))).toThrow('synchronous')
  })

  test('every move the queue makes is one the contract allows', () => {
    // A spot check that the moves used above exist; transitionJob throws on any other.
    for (const [from, to] of [
      ['queued', 'running'],
      ['running', 'queued'],
      ['running', 'review_ready'],
      ['running', 'failed'],
      ['running', 'cancelled'],
      ['failed', 'queued'],
      ['review_ready', 'queued'],
      ['failed', 'expired'],
      ['review_ready', 'expired'],
      ['uploading', 'expired'],
    ] as const)
      expect(JOB_TRANSITIONS[from]).toContain(to)
  })
})

describe('disk and the claim', () => {
  test('a runner that refuses everything reserves nothing: a full disk does not hold it up', async () => {
    const full = await openQueue(join(dir, 'scenes.db'), { now: () => clock, freeBytes: () => 0 })
    await insertQueuedJob(full)
    expect(full.claimNext('worker-a', 1000).kind).toBe('disk_short')
    expect(full.claimNext('worker-a', 1000, { reserveDisk: false }).kind).toBe('claimed')
    full.close()
  })

  test('when the oldest job does not fit, the next one that does is taken', async () => {
    const small = await openQueue(join(dir, 'scenes.db'), {
      now: () => clock,
      freeBytes: () => 100,
      reservation: { scratchBytes: 10, outputBytes: 10, logBytes: 10, reserveBytes: 10 },
    })
    const big = await insertQueuedJob(small, {
      files: [{ path: 'a.blend', content: 'x'.repeat(200) }],
    })
    clock += 1
    const fits = await insertQueuedJob(small, {
      files: [{ path: 'b.blend', content: 'x'.repeat(20) }],
    })
    const claim = small.claimNext('worker-a', 1000)
    expect(claim.kind === 'claimed' && claim.lease.jobId).toBe(fits.jobId)
    expect(small.getJob(big.jobId)!.state).toBe('queued')
    small.close()
  })
})

describe('retry past the handoff', () => {
  test('a job that never passed the upload handoff, or never ran, cannot be retried into the queue', async () => {
    queue.db
      .query(
        `INSERT INTO import_jobs (id, state, principal, profile, created_at, updated_at)
         VALUES (?, 'failed', 'admin', 'balanced', ?, ?)`,
      )
      .run('c'.repeat(32), clock, clock)
    expect(queue.retry('c'.repeat(32))).toEqual({
      ok: false,
      reason: 'not_retryable',
      state: 'failed',
    })
    const { jobId } = await insertQueuedJob(queue)
    queue.db.query(`UPDATE import_jobs SET state = 'failed' WHERE id = ?`).run(jobId)
    expect(queue.retry(jobId)).toEqual({ ok: false, reason: 'not_retryable', state: 'failed' })
  })
})

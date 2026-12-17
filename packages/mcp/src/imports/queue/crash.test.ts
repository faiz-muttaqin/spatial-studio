import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attemptDir, jobDir, sourcePath } from '../contract'
import { ImportWorker } from '../worker/loop'
import { REFUSING_RUNNER } from '../worker/runner'
import { DEFAULT_RECONCILE, isQuiet } from './housekeeping'
import type { ImportQueue, ImportStep } from './store'
import {
  consistencyProblems,
  GIT_SHA,
  insertQueuedJob,
  insertUploadingJob,
  openQueue,
  runChild,
  setJobState,
  tempDir,
} from './test-support/fixtures'
import { cannedRunner } from './test-support/runners'

// Separate processes on a shared machine: generous limits, hooks included.
setDefaultTimeout(120_000)

/**
 * Crash injection: a child process runs one step of the pipeline and SIGKILLs itself at a named
 * point (inside a transaction, or between a commit and the file work that follows it). The
 * parent then reconciles at a time past every lease and grace period and checks that no job is
 * stuck, no file is orphaned, no attempt is doubled, a second reconcile is quiet, and the job
 * still runs to its proper end.
 */

const LEASE_MS = 60_000
const PAST_EVERYTHING = () => Date.now() + LEASE_MS + DEFAULT_RECONCILE.abandonedGraceMs + 1

let dir: string
let cleanup: () => void
let databasePath: string
let queue: ImportQueue

beforeEach(async () => {
  ;({ dir, cleanup } = tempDir())
  databasePath = join(dir, 'scenes.db')
  queue = await openQueue(databasePath)
})

afterEach(() => {
  queue.close()
  cleanup()
})

async function crashAt(command: string, crashAt: ImportStep, extra: Record<string, unknown> = {}) {
  const result = await runChild(command, { databasePath, crashAt, leaseMs: LEASE_MS, ...extra })
  expect(result.signal, `${crashAt}: ${result.stdout}${result.stderr}`).toBe('SIGKILL')
}

/** Reconciles past every lease and grace period and checks the invariants; returns that time. */
async function recover(): Promise<number> {
  const at = PAST_EVERYTHING()
  await queue.reconcile(at)
  expect(consistencyProblems(queue, at)).toEqual([])
  expect(isQuiet(await queue.reconcile(at))).toBe(true)
  return at
}

async function drain(runner = REFUSING_RUNNER) {
  const worker = new ImportWorker({ queue, runner, applicationGitSha: GIT_SHA, leaseMs: LEASE_MS })
  for (let i = 0; i < 10; i++) if ((await worker.runOnce()).kind !== 'ran') return
  throw new Error('the queue did not drain')
}

describe('crash while the worker runs an attempt (refusing runner)', () => {
  const points: [ImportStep, number][] = [
    // [crash point, attempts the job has made before recovery]
    ['claim:in-transaction', 0],
    ['claim:committed', 1],
    ['prepare:directories', 1],
    ['prepare:request-written', 1],
    ['attempt:running', 1],
    ['complete:in-transaction', 1],
    ['complete:committed', 1],
    ['reconcile:removing', 1],
    ['attempt:pruned', 1],
  ]
  for (const [point, attemptsBefore] of points)
    test(point, async () => {
      const { jobId } = await insertQueuedJob(queue)
      await crashAt('worker', point)
      expect(queue.getJob(jobId)!.attempt_count).toBe(attemptsBefore)
      await recover()
      await drain()
      const job = queue.getJob(jobId)!
      // A crash before the outcome was committed costs one attempt; after it, none.
      const committed = ['complete:committed', 'reconcile:removing', 'attempt:pruned'].includes(
        point,
      )
      const expectedAttempts = attemptsBefore === 0 || committed ? Math.max(1, attemptsBefore) : 2
      expect(job).toMatchObject({ state: 'failed', error_code: 'isolation_unavailable' })
      expect(queue.listAttempts(jobId).map((a) => a.number)).toEqual(
        Array.from({ length: expectedAttempts }, (_, i) => i + 1),
      )
      expect(existsSync(join(jobDir(queue.root, jobId), 'attempts'))).toBe(false)
      expect(consistencyProblems(queue, PAST_EVERYTHING())).toEqual([])
    }, 30_000)
})

describe('crash while the worker runs a successful attempt (canned runner)', () => {
  test('after the result is collected, before it is recorded', async () => {
    const { jobId } = await insertQueuedJob(queue)
    await crashAt('worker', 'attempt:result-collected', { runner: 'canned-succeed' })
    const [first] = queue.listAttempts(jobId)
    expect(existsSync(join(attemptDir(queue.root, jobId, first!.id), 'result.json'))).toBe(true)
    await recover()
    // The unrecorded outputs of the lost attempt are gone; a new attempt produces its own.
    expect(existsSync(attemptDir(queue.root, jobId, first!.id))).toBe(false)
    await drain(cannedRunner('succeed'))
    expect(queue.getJob(jobId)!.state).toBe('review_ready')
    expect(queue.listAttempts(jobId).map((a) => [a.number, a.state])).toEqual([
      [1, 'failed'],
      [2, 'succeeded'],
    ])
    expect(consistencyProblems(queue, PAST_EVERYTHING())).toEqual([])
  }, 30_000)

  test('after the outcome is committed, before the attempt is pruned', async () => {
    const { jobId } = await insertQueuedJob(queue)
    await crashAt('worker', 'complete:committed', { runner: 'canned-succeed' })
    expect(queue.getJob(jobId)!.state).toBe('review_ready')
    const [attempt] = queue.listAttempts(jobId)
    const root = attemptDir(queue.root, jobId, attempt!.id)
    expect(existsSync(join(root, 'scratch', 'intermediate.bin'))).toBe(true)
    await recover()
    expect(existsSync(join(root, 'scratch'))).toBe(false)
    expect(existsSync(join(root, 'input'))).toBe(false)
    expect(existsSync(join(root, 'request.json'))).toBe(false)
    expect(existsSync(join(root, 'output', 'model.glb'))).toBe(true)
    expect(existsSync(join(root, 'result.json'))).toBe(true)
    expect(existsSync(join(root, 'logs', 'converter.log'))).toBe(true)
    expect(queue.listAttempts(jobId)).toHaveLength(1)
  }, 30_000)
})

describe('crash while cancelling', () => {
  test('after the cancel is committed, before the attempt is stopped', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const claim = queue.claimNext('other-worker', LEASE_MS)
    if (claim.kind !== 'claimed') throw new Error()
    const root = attemptDir(queue.root, jobId, claim.lease.attemptId)
    mkdirSync(join(root, 'scratch'), { recursive: true })
    writeFileSync(join(root, 'scratch', 'working.bin'), 'in progress')
    await crashAt('cancel', 'cancel:committed', { jobId })
    expect(queue.getJob(jobId)!.state).toBe('cancelled')
    expect(queue.getAttempt(claim.lease.attemptId)).toMatchObject({
      state: 'cancelled',
      finished_at: null,
    })
    // Within the grace period the cancelled attempt may still be running: its files stay.
    await queue.reconcile()
    expect(existsSync(join(root, 'scratch', 'working.bin'))).toBe(true)
    await recover()
    expect(existsSync(jobDir(queue.root, jobId))).toBe(false)
    expect(queue.heartbeat(claim.lease)).toEqual({ ok: false, reason: 'cancelled' })
  }, 30_000)
})

describe('crash inside reconcile', () => {
  test('after a lease is released, before anything is removed', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const claim = queue.claimNext('dead-worker', 1000)
    if (claim.kind !== 'claimed') throw new Error()
    mkdirSync(join(attemptDir(queue.root, jobId, claim.lease.attemptId), 'scratch'), {
      recursive: true,
    })
    await crashAt('reconcile', 'reconcile:lease-released', { now: PAST_EVERYTHING() })
    expect(queue.getJob(jobId)!.state).toBe('queued')
    await recover()
    await drain()
    expect(queue.listAttempts(jobId).map((a) => a.number)).toEqual([1, 2])
  }, 30_000)

  test('after an upload is expired, before its staging files are removed', async () => {
    const { jobId } = insertUploadingJob(queue, { expiresAt: Date.now(), parts: ['abc'] })
    await crashAt('reconcile', 'reconcile:upload-expired', { now: PAST_EVERYTHING() })
    expect(queue.getJob(jobId)!.state).toBe('expired')
    expect(existsSync(jobDir(queue.root, jobId))).toBe(true)
    await recover()
    expect(existsSync(jobDir(queue.root, jobId))).toBe(false)
  }, 30_000)

  test('after a finished job is expired, before its files are removed', async () => {
    const { jobId } = await insertQueuedJob(queue)
    await drain()
    const dayAgo = Date.now() - 25 * 60 * 60 * 1000
    setJobState(queue, jobId, 'failed', dayAgo, dayAgo)
    await crashAt('reconcile', 'reconcile:finished-expired', { now: Date.now() })
    expect(queue.getJob(jobId)!.state).toBe('expired')
    await recover()
    expect(existsSync(jobDir(queue.root, jobId))).toBe(false)
    expect(queue.listFiles(jobId).every((f) => f.state === 'deleted')).toBe(true)
  }, 30_000)

  test('after missing files are recorded: the job was failed in the same transaction', async () => {
    const { jobId, fileIds } = await insertQueuedJob(queue)
    unlinkSync(sourcePath(queue.root, jobId, fileIds[0]!))
    await crashAt('reconcile', 'reconcile:file-missing', { now: Date.now() })
    expect(queue.getJob(jobId)).toMatchObject({ state: 'failed', error_code: 'manifest_mismatch' })
    await recover()
  }, 30_000)

  test('half way through removing a tree', async () => {
    const { jobId } = await insertQueuedJob(queue, {
      files: [
        { path: 'a.blend', content: 'a' },
        { path: 'textures/b.png', role: 'dependency', content: 'bb' },
        { path: 'textures/c.png', role: 'dependency', content: 'ccc' },
      ],
    })
    setJobState(queue, jobId, 'cancelled')
    await crashAt('reconcile', 'reconcile:removing', { now: Date.now() })
    expect(existsSync(jobDir(queue.root, jobId))).toBe(true)
    await recover()
    expect(existsSync(jobDir(queue.root, jobId))).toBe(false)
  }, 30_000)
})

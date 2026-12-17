import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { attemptDir, jobDir, sourcePath, stagingPath } from '../contract'
import { isQuiet } from './housekeeping'
import type { ImportQueue, Lease } from './store'
import {
  consistencyProblems,
  insertQueuedJob,
  insertUploadingJob,
  openQueue,
  setJobState,
  tempDir,
  walkFiles,
} from './test-support/fixtures'

const HOUR = 60 * 60 * 1000

let dir: string
let cleanup: () => void
let clock: number
let queue: ImportQueue
let outside: string

beforeEach(async () => {
  ;({ dir, cleanup } = tempDir())
  // Real time: the orphan grace compares directory mtimes with this clock.
  clock = Date.now()
  queue = await openQueue(join(dir, 'scenes.db'), { now: () => clock })
  outside = join(dir, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'canary.txt'), 'must survive')
})

afterEach(() => {
  queue.close()
  cleanup()
})

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex')

/** Runs a fake attempt to the end: files written as a converter would, some recorded, some not. */
function finishAttempt(jobId: string, status: 'review_ready' | 'failed' = 'review_ready'): Lease {
  const claim = queue.claimNext('worker-a', 60_000)
  if (claim.kind !== 'claimed' || claim.lease.jobId !== jobId) throw new Error('claim failed')
  const lease = claim.lease
  const root = attemptDir(queue.root, jobId, lease.attemptId)
  for (const sub of ['input', 'scratch', 'output', 'logs'])
    mkdirSync(join(root, sub), { recursive: true })
  const written = {
    'output/model.glb': 'model',
    'logs/run.log': 'log line',
    'result.json': '{}',
    'scratch/intermediate.bin': 'scratch scratch',
    'input/model.blend': 'source copy',
    'request.json': '{"r":1}',
  }
  for (const [path, content] of Object.entries(written)) writeFileSync(join(root, path), content)
  const recorded = [
    ['output', 'output/model.glb'],
    ['log', 'logs/run.log'],
    ['report', 'result.json'],
  ] as const
  const files = recorded.map(([role, relativePath]) => ({
    role,
    relativePath,
    bytes: Buffer.byteLength(written[relativePath]),
    sha256: sha256(written[relativePath]),
  }))
  const done = queue.complete(
    lease,
    status === 'review_ready'
      ? { status, route: 'blender', reportSha256: files[2].sha256, files }
      : { status, code: 'converter_crashed', detail: 'boom', files },
  )
  if (!done.ok) throw new Error('complete refused')
  return lease
}

const relative = (paths: string[]) => paths.map((p) => p.slice(queue.root.length + 1))

/** Allocated bytes (`blocks × 512`) of every file under the root, to check what a run reclaims. */
const allocation = () =>
  new Map(
    walkFiles(queue.root).map((p) => [p, lstatSync(p).isFile() ? lstatSync(p).blocks * 512 : 0]),
  )
const reclaimedSince = (before: Map<string, number>) =>
  [...before].filter(([p]) => !existsSync(p)).reduce((sum, [, bytes]) => sum + bytes, 0)

describe('lease recovery', () => {
  test('an expired lease goes back to queued, and to failed on the last attempt', async () => {
    const { jobId } = await insertQueuedJob(queue)
    for (let attempt = 1; attempt <= 3; attempt++) {
      const claim = queue.claimNext('worker-a', 1000)
      expect(claim.kind).toBe('claimed')
      clock += 1000
      const report = await queue.reconcile()
      if (attempt < 3) {
        expect(report.leasesRequeued).toEqual([jobId])
        expect(queue.getJob(jobId)).toMatchObject({ state: 'queued', lease_owner: null })
      } else {
        expect(report.leasesFailed).toEqual([jobId])
        expect(queue.getJob(jobId)).toMatchObject({ state: 'failed', error_code: 'internal_error' })
      }
    }
    expect(queue.listAttempts(jobId).map((a) => a.state)).toEqual(['failed', 'failed', 'failed'])
    expect(consistencyProblems(queue, clock)).toEqual([])
  })

  test('a queued job that has used every attempt (the limit was lowered) is failed', async () => {
    const { jobId } = await insertQueuedJob(queue)
    queue.db.query('UPDATE import_jobs SET attempt_count = 3 WHERE id = ?').run(jobId)
    // Keep attempt_count consistent with the attempt rows the checker expects.
    for (let n = 1; n <= 3; n++)
      queue.db
        .query(
          `INSERT INTO import_attempts (id, job_id, number, state, created_at, finished_at)
           VALUES (?, ?, ?, 'failed', ?, ?)`,
        )
        .run(`${'0'.repeat(31)}${n}`, jobId, n, clock, clock)
    const report = await queue.reconcile()
    expect(report.attemptLimitFailed).toEqual([jobId])
    expect(queue.getJob(jobId)).toMatchObject({ state: 'failed', error_code: 'internal_error' })
    expect(consistencyProblems(queue, clock)).toEqual([])
  })

  test('a live lease is left alone', async () => {
    const { jobId } = await insertQueuedJob(queue)
    queue.claimNext('worker-a', 1000)
    clock += 999
    expect((await queue.reconcile()).leasesRequeued).toEqual([])
    expect(queue.getJob(jobId)!.state).toBe('running')
  })

  test('an abandoned attempt directory is kept for the grace period, then removed', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const claim = queue.claimNext('worker-a', 1000)
    if (claim.kind !== 'claimed') throw new Error()
    const root = attemptDir(queue.root, jobId, claim.lease.attemptId)
    mkdirSync(join(root, 'scratch'), { recursive: true })
    writeFileSync(join(root, 'scratch', 'half.bin'), 'half written')
    clock += 1000
    await queue.reconcile(clock, { abandonedGraceMs: 10_000 })
    expect(existsSync(join(root, 'scratch', 'half.bin'))).toBe(true)
    clock += 10_000
    const before = allocation()
    const report = await queue.reconcile(clock, { abandonedGraceMs: 10_000 })
    expect(existsSync(root)).toBe(false)
    expect(report.reclaimedBytes).toBe(reclaimedSince(before))
    expect(report.reclaimedBytes).toBeGreaterThan(0)
    expect(consistencyProblems(queue, clock, 10_000)).toEqual([])
  })
})

describe('abandoned uploads', () => {
  test('an upload past its expiry becomes expired and its staging files go', async () => {
    const { jobId, fileIds } = insertUploadingJob(queue, { expiresAt: clock, parts: ['abc', 'de'] })
    const live = insertUploadingJob(queue, { expiresAt: clock + 1 })
    const before = allocation()
    const report = await queue.reconcile()
    expect(report.uploadsExpired).toEqual([jobId])
    expect(report.reclaimedBytes).toBe(reclaimedSince(before))
    expect(report.removedFiles).toBe(2)
    expect(queue.getJob(jobId)!.state).toBe('expired')
    for (const id of fileIds) expect(existsSync(stagingPath(queue.root, jobId, id))).toBe(false)
    expect(existsSync(jobDir(queue.root, jobId))).toBe(false)
    expect(queue.listFiles(jobId).map((f) => f.state)).toEqual(['deleted', 'deleted'])
    const sessions = queue.db
      .query('SELECT state FROM import_upload_sessions WHERE job_id = ?')
      .all(jobId) as { state: string }[]
    expect(sessions.map((s) => s.state)).toEqual(['expired', 'expired'])
    // The upload still owns the one that has not expired: nothing of it is touched.
    expect(queue.getJob(live.jobId)!.state).toBe('uploading')
    expect(existsSync(stagingPath(queue.root, live.jobId, live.fileIds[0]!))).toBe(true)
  })
})

describe('retention', () => {
  test('failed and review_ready jobs expire after 24 hours, and not before', async () => {
    const failed = await insertQueuedJob(queue)
    finishAttempt(failed.jobId, 'failed')
    const review = await insertQueuedJob(queue)
    finishAttempt(review.jobId, 'review_ready')
    clock += 24 * HOUR - 1
    let report = await queue.reconcile()
    expect(report.finishedExpired).toEqual([])
    // Unrecorded attempt files go at once; recorded ones and the source stay.
    expect(
      relative(walkFiles(jobDir(queue.root, review.jobId))).map((p) =>
        p.split('/').slice(1).join('/'),
      ),
    ).toEqual([
      expect.stringMatching(/^attempts\/[0-9a-f]+\/logs\/run\.log$/),
      expect.stringMatching(/^attempts\/[0-9a-f]+\/output\/model\.glb$/),
      expect.stringMatching(/^attempts\/[0-9a-f]+\/result\.json$/),
      expect.stringMatching(/^source\/[0-9a-f]+$/),
    ])
    clock += 1
    report = await queue.reconcile()
    expect(report.finishedExpired.sort()).toEqual([failed.jobId, review.jobId].sort())
    expect(existsSync(jobDir(queue.root, failed.jobId))).toBe(false)
    expect(existsSync(jobDir(queue.root, review.jobId))).toBe(false)
    expect(queue.listFiles(review.jobId).every((f) => f.state === 'deleted')).toBe(true)
    // The rows stay as the compact record, hashes included.
    expect(queue.listFiles(review.jobId).every((f) => f.sha256)).toBe(true)
    expect(consistencyProblems(queue, clock)).toEqual([])
  })

  test('published: ephemeral removes everything, retain-source keeps the source, retain-all keeps all', async () => {
    const jobs = {} as Record<'ephemeral' | 'retain-source' | 'retain-all', string>
    for (const retention of ['ephemeral', 'retain-source', 'retain-all'] as const) {
      const { jobId } = await insertQueuedJob(queue, { retention })
      finishAttempt(jobId)
      setJobState(queue, jobId, 'published')
      jobs[retention] = jobId
    }
    const before = allocation()
    const report = await queue.reconcile()
    // Exactly the files that went are counted, by the blocks they held.
    expect(report.reclaimedBytes).toBe(reclaimedSince(before))
    // Ephemeral: source, three recorded and three unrecorded files; retain-source: the six
    // attempt files; retain-all: the three unrecorded ones.
    expect(report.removedFiles).toBe(7 + 6 + 3)
    expect(existsSync(jobDir(queue.root, jobs.ephemeral))).toBe(false)
    const kept = (jobId: string) =>
      relative(walkFiles(jobDir(queue.root, jobId))).map((p) => p.split('/')[1])
    expect(kept(jobs['retain-source'])).toEqual(['source'])
    expect(kept(jobs['retain-all']).sort()).toEqual(['attempts', 'attempts', 'attempts', 'source'])
    const states = (jobId: string) =>
      queue
        .listFiles(jobId)
        .map((f) => `${f.role}:${f.state}`)
        .sort()
    expect(states(jobs.ephemeral)).toEqual([
      'log:deleted',
      'output:deleted',
      'report:deleted',
      'source:deleted',
    ])
    expect(states(jobs['retain-source'])).toEqual([
      'log:deleted',
      'output:deleted',
      'report:deleted',
      'source:present',
    ])
    expect(states(jobs['retain-all'])).toEqual([
      'log:present',
      'output:present',
      'report:present',
      'source:present',
    ])
    expect(consistencyProblems(queue, clock)).toEqual([])
    expect(isQuiet(await queue.reconcile())).toBe(true)
  })

  test('active jobs are never cleaned', async () => {
    const queued = await insertQueuedJob(queue)
    const running = await insertQueuedJob(queue)
    const claim = queue.claimNext('worker-a', 60_000)
    if (claim.kind !== 'claimed') throw new Error()
    // The claim took the older job: `queued` above. Use whichever is running.
    const runningId = claim.lease.jobId
    const queuedId = runningId === queued.jobId ? running.jobId : queued.jobId
    const live = attemptDir(queue.root, runningId, claim.lease.attemptId)
    mkdirSync(join(live, 'scratch'), { recursive: true })
    writeFileSync(join(live, 'scratch', 'working.bin'), 'in progress')
    const uploading = insertUploadingJob(queue, { expiresAt: clock + HOUR })
    const before = walkFiles(queue.root)
    const report = await queue.reconcile()
    expect(report.removedFiles).toBe(0)
    expect(walkFiles(queue.root)).toEqual(before)
    expect(queue.getJob(queuedId)!.state).toBe('queued')
    expect(queue.getJob(uploading.jobId)!.state).toBe('uploading')
  })
})

describe('source files without a present row', () => {
  test('are removed once the upload no longer owns the job (a crash between rename and commit)', async () => {
    const { jobId, fileIds } = await insertQueuedJob(queue)
    const stray = sourcePath(queue.root, jobId, 'e'.repeat(32))
    writeFileSync(stray, 'renamed but never recorded')
    await queue.reconcile()
    expect(existsSync(stray)).toBe(false)
    expect(existsSync(sourcePath(queue.root, jobId, fileIds[0]!))).toBe(true)
  })
})

describe('recorded files missing on disk', () => {
  test('a queued job whose source is gone is failed with manifest_mismatch', async () => {
    const { jobId, fileIds } = await insertQueuedJob(queue)
    unlinkSync(sourcePath(queue.root, jobId, fileIds[0]!))
    const report = await queue.reconcile()
    expect(report.missingFiles).toEqual(fileIds)
    expect(report.jobsFailedForMissingFiles).toEqual([jobId])
    expect(queue.getJob(jobId)).toMatchObject({ state: 'failed', error_code: 'manifest_mismatch' })
    // No attempt was recorded, because none ran.
    expect(queue.listAttempts(jobId)).toEqual([])
    expect(isQuiet(await queue.reconcile())).toBe(true)
  })

  test('a review candidate whose output is gone is failed; a changed size counts as missing', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const lease = finishAttempt(jobId)
    writeFileSync(
      join(attemptDir(queue.root, jobId, lease.attemptId), 'output', 'model.glb'),
      'longer model',
    )
    const report = await queue.reconcile()
    expect(report.jobsFailedForMissingFiles).toEqual([jobId])
    expect(queue.getJob(jobId)).toMatchObject({ state: 'failed', error_code: 'manifest_mismatch' })
    expect(consistencyProblems(queue, clock)).toEqual([])
  })

  test('a source replaced by a link to a file outside is treated as missing, and only the link goes', async () => {
    const { jobId, fileIds } = await insertQueuedJob(queue)
    const path = sourcePath(queue.root, jobId, fileIds[0]!)
    writeFileSync(join(outside, 'same-size'), 'source bytes')
    rmSync(path, { force: true })
    symlinkSync(join(outside, 'same-size'), path)
    await queue.reconcile()
    expect(queue.getJob(jobId)!.state).toBe('failed')
    expect(existsSync(path)).toBe(false)
    expect(readFileSync(join(outside, 'same-size'), 'utf8')).toBe('source bytes')
  })
})

describe('orphans and links', () => {
  test('a job directory with no row is removed after the grace period; unknown names are only reported', async () => {
    const orphan = jobDir(queue.root, 'f'.repeat(32))
    mkdirSync(join(orphan, 'source'), { recursive: true })
    writeFileSync(join(orphan, 'source', 'x'), 'orphaned')
    mkdirSync(join(queue.root, 'Not-An-Id'))
    const mtime = lstatSync(orphan).mtimeMs
    let report = await queue.reconcile(mtime + 1000, { orphanGraceMs: 2000 })
    expect(existsSync(orphan)).toBe(true)
    const before = allocation()
    report = await queue.reconcile(mtime + 2000, { orphanGraceMs: 2000 })
    expect(existsSync(orphan)).toBe(false)
    expect(report.reclaimedBytes).toBe(reclaimedSince(before))
    expect(report.removedFiles).toBe(1)
    expect(report.unknownEntries).toEqual(['Not-An-Id'])
    expect(existsSync(join(queue.root, 'Not-An-Id'))).toBe(true)
  })

  test('links planted anywhere under the root are removed as links; nothing outside is touched', async () => {
    // An expired job with a link to a directory outside.
    const expired = await insertQueuedJob(queue)
    setJobState(queue, expired.jobId, 'expired')
    symlinkSync(outside, join(jobDir(queue.root, expired.jobId), 'escape'))
    // A reviewable job with a link inside a finished attempt's scratch, and a recorded output.
    const review = await insertQueuedJob(queue)
    const lease = finishAttempt(review.jobId)
    const reviewAttempt = attemptDir(queue.root, review.jobId, lease.attemptId)
    symlinkSync(join(outside, 'canary.txt'), join(reviewAttempt, 'scratch', 'evil'))
    symlinkSync(outside, join(reviewAttempt, 'output', 'dir-link'))
    // A job whose whole attempts/ directory is a link to a look-alike tree outside.
    const linked = await insertQueuedJob(queue)
    setJobState(queue, linked.jobId, 'failed')
    const fakeAttempt = join(outside, 'attempts', 'e'.repeat(32))
    mkdirSync(fakeAttempt, { recursive: true })
    writeFileSync(join(fakeAttempt, 'canary.txt'), 'must survive')
    symlinkSync(join(outside, 'attempts'), join(jobDir(queue.root, linked.jobId), 'attempts'))
    // A root-level link with a job-shaped name and no job row.
    symlinkSync(outside, jobDir(queue.root, 'd'.repeat(32)))

    const outsideBefore = walkFiles(outside)
    clock += 1000
    const report = await queue.reconcile(clock, { orphanGraceMs: 0 })

    expect(walkFiles(outside)).toEqual(outsideBefore)
    expect(readFileSync(join(outside, 'canary.txt'), 'utf8')).toBe('must survive')
    expect(readFileSync(join(fakeAttempt, 'canary.txt'), 'utf8')).toBe('must survive')
    expect(existsSync(jobDir(queue.root, expired.jobId))).toBe(false)
    expect(existsSync(join(reviewAttempt, 'scratch'))).toBe(false)
    expect(existsSync(join(reviewAttempt, 'output', 'dir-link'))).toBe(false)
    expect(existsSync(join(reviewAttempt, 'output', 'model.glb'))).toBe(true)
    expect(existsSync(join(jobDir(queue.root, linked.jobId), 'attempts'))).toBe(false)
    expect(existsSync(join(jobDir(queue.root, linked.jobId), 'source'))).toBe(true)
    expect(existsSync(jobDir(queue.root, 'd'.repeat(32)))).toBe(false)
    expect(report.errors).toEqual([])
    expect(consistencyProblems(queue, clock)).toEqual([])
  })
})

describe('errors', () => {
  test('an unreadable directory is reported and does not stop housekeeping for other jobs', async () => {
    const review = await insertQueuedJob(queue)
    const lease = finishAttempt(review.jobId)
    const output = join(attemptDir(queue.root, review.jobId, lease.attemptId), 'output')
    const expired = await insertQueuedJob(queue)
    setJobState(queue, expired.jobId, 'expired')
    chmodSync(output, 0o000)
    try {
      const report = await queue.reconcile()
      expect(report.errors.length).toBeGreaterThan(0)
      // Unreadable is not missing: the review candidate is not failed for it.
      expect(queue.getJob(review.jobId)!.state).toBe('review_ready')
      expect(existsSync(jobDir(queue.root, expired.jobId))).toBe(false)
    } finally {
      chmodSync(output, 0o750)
    }
  })
})

describe('idempotence', () => {
  test('a second run straight after the first changes nothing', async () => {
    const a = await insertQueuedJob(queue)
    finishAttempt(a.jobId, 'failed')
    const b = await insertQueuedJob(queue)
    finishAttempt(b.jobId)
    setJobState(queue, b.jobId, 'published')
    const c = await insertQueuedJob(queue)
    queue.claimNext('worker-a', 1000)
    insertUploadingJob(queue, { expiresAt: clock })
    const orphan = jobDir(queue.root, 'f'.repeat(32))
    mkdirSync(orphan)
    clock += 25 * HOUR
    const first = await queue.reconcile(clock, { orphanGraceMs: 0 })
    expect(isQuiet(first)).toBe(false)
    const second = await queue.reconcile(clock, { orphanGraceMs: 0 })
    expect(second).toMatchObject({ removedFiles: 0, removedDirs: 0, reclaimedBytes: 0 })
    expect(isQuiet(second)).toBe(true)
    expect(consistencyProblems(queue, clock)).toEqual([])
    expect(queue.getJob(c.jobId)!.state).toBe('queued')
  })
})

/** Wraps the database's `query` so a test can intervene in, or break, one statement. */
function interceptQuery(
  match: (sql: string) => boolean,
  wrap: (
    statement: ReturnType<ImportQueue['db']['query']>,
  ) => ReturnType<ImportQueue['db']['query']>,
) {
  const original = queue.db.query.bind(queue.db)
  queue.db.query = (sql: string) => {
    const statement = original(sql)
    return match(sql) ? wrap(statement) : statement
  }
  return () => {
    queue.db.query = original
  }
}

describe('isolation', () => {
  test('a corrupt row is reported and its job failed; the rest of the run goes on', async () => {
    const poisoned = await insertQueuedJob(queue)
    queue.db
      .query(
        `INSERT INTO import_files (id, job_id, role, manifest_path, bytes, sha256, state,
           created_at, updated_at)
         VALUES ('Bad-Id', ?, 'dependency', 'x.png', 1, ?, 'present', ?, ?)`,
      )
      .run(poisoned.jobId, 'a'.repeat(64), clock, clock)
    const healthy = await insertQueuedJob(queue)
    const expired = await insertQueuedJob(queue)
    setJobState(queue, expired.jobId, 'expired')
    const report = await queue.reconcile()
    expect(report.corruptFiles).toEqual(['Bad-Id'])
    expect(queue.getJob(poisoned.jobId)).toMatchObject({
      state: 'failed',
      error_code: 'internal_error',
    })
    expect(queue.getJob(healthy.jobId)!.state).toBe('queued')
    expect(existsSync(jobDir(queue.root, expired.jobId))).toBe(false)
    expect(isQuiet(await queue.reconcile())).toBe(true)
  })

  test('a pass that throws on every run is reported, and the sweep still frees the disk', async () => {
    const expired = await insertQueuedJob(queue)
    setJobState(queue, expired.jobId, 'expired')
    const restore = interceptQuery(
      (sql) => sql.includes(`WHERE state = 'running'`) && sql.includes('lease_expires_at <='),
      () => {
        throw new Error('database or disk is full')
      },
    )
    try {
      const report = await queue.reconcile()
      expect(report.errors).toEqual(['leases: database or disk is full'])
      expect(existsSync(jobDir(queue.root, expired.jobId))).toBe(false)
    } finally {
      restore()
    }
  })
})

describe('expiry is checked again inside its transaction', () => {
  test('an upload extended between the read and the expiry is not expired', async () => {
    const { jobId } = insertUploadingJob(queue, { expiresAt: clock - 1 })
    const restore = interceptQuery(
      (sql) => sql.includes(`state IN ('uploading', 'validating')`) && sql.startsWith('SELECT'),
      (statement) => ({
        get: statement.get.bind(statement),
        run: statement.run.bind(statement),
        all: (...params) => {
          const rows = statement.all(...params)
          // The upload extends the job (phase 2's extendJob) after the read.
          queue.db
            .query('UPDATE import_jobs SET expires_at = ? WHERE id = ?')
            .run(clock + 60_000, jobId)
          return rows
        },
      }),
    )
    try {
      const report = await queue.reconcile()
      expect(report.uploadsExpired).toEqual([])
      expect(queue.getJob(jobId)!.state).toBe('uploading')
    } finally {
      restore()
    }
  })

  test('a validating job expires once its expires_at has passed, and not before', async () => {
    const { jobId } = insertUploadingJob(queue, { expiresAt: clock + 1000 })
    setJobState(queue, jobId, 'validating', undefined, clock + 1000)
    expect((await queue.reconcile()).uploadsExpired).toEqual([])
    clock += 1000
    expect((await queue.reconcile()).uploadsExpired).toEqual([jobId])
    expect(queue.getJob(jobId)).toMatchObject({ state: 'expired', expires_at: null })
  })
})

describe('jobs that would otherwise wait forever', () => {
  test('a job queued longer than the maximum age is failed, so its source does not pile up', async () => {
    const old = await insertQueuedJob(queue, { now: clock - 24 * HOUR })
    const fresh = await insertQueuedJob(queue, { now: clock - 23 * HOUR })
    const report = await queue.reconcile()
    expect(report.queuedTooLong).toEqual([old.jobId])
    expect(queue.getJob(old.jobId)).toMatchObject({ state: 'failed', error_code: 'internal_error' })
    expect(queue.getJob(old.jobId)!.expires_at).toBe(clock + 24 * HOUR)
    expect(queue.getJob(fresh.jobId)!.state).toBe('queued')
  })

  test('a job stuck in publishing goes back to review_ready', async () => {
    const { jobId } = await insertQueuedJob(queue)
    setJobState(queue, jobId, 'publishing', clock - 30 * 60_000)
    const report = await queue.reconcile()
    expect(report.publishingRecovered).toEqual([jobId])
    expect(queue.getJob(jobId)).toMatchObject({
      state: 'review_ready',
      error_code: 'internal_error',
    })
    expect(queue.getJob(jobId)!.expires_at).toBe(clock + 24 * HOUR)
  })
})

describe('cost', () => {
  test('reconcile yields to the event loop between batches', async () => {
    for (let i = 0; i < 120; i++) {
      const { jobId } = await insertQueuedJob(queue)
      setJobState(queue, jobId, 'cancelled')
    }
    const ticksDuring = async (batchSize: number) => {
      let ticks = 0
      let done = false
      const spin = () => {
        ticks += 1
        if (!done) setImmediate(spin)
      }
      setImmediate(spin)
      await queue.reconcile(clock, { batchSize })
      done = true
      return ticks
    }
    const unbatched = await ticksDuring(1_000_000)
    for (let i = 0; i < 120; i++) {
      const { jobId } = await insertQueuedJob(queue)
      setJobState(queue, jobId, 'cancelled')
    }
    const batched = await ticksDuring(10)
    expect(batched).toBeGreaterThan(unbatched + 10)
  })

  test('a recent run skips terminal jobs already tidied; a full run still checks them', async () => {
    const { jobId } = await insertQueuedJob(queue, { retention: 'retain-source' })
    setJobState(queue, jobId, 'published', clock - HOUR)
    await queue.reconcile()
    const junk = join(jobDir(queue.root, jobId), 'junk')
    writeFileSync(junk, 'planted later')
    await queue.reconcile(clock, { scope: 'recent', since: clock - 60_000 })
    expect(existsSync(junk)).toBe(true)
    await queue.reconcile(clock, { scope: 'full' })
    expect(existsSync(junk)).toBe(false)
    expect(existsSync(jobDir(queue.root, jobId))).toBe(true)
  })
})

describe('clock steps', () => {
  test('a step back or forward neither loses work nor runs it twice', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const claim = queue.claimNext('worker-a', 60_000)
    if (claim.kind !== 'claimed') throw new Error()
    clock -= 2 * HOUR
    const back = await queue.reconcile()
    expect(back.leasesRequeued).toEqual([])
    expect(queue.getJob(jobId)!.state).toBe('running')
    expect(queue.heartbeat(claim.lease).ok).toBe(true)
    clock += 2 * HOUR + 2 * 24 * HOUR
    const forward = await queue.reconcile()
    expect(forward.leasesRequeued).toEqual([jobId])
    expect(
      queue.complete(claim.lease, { status: 'failed', code: 'internal_error', detail: 'late' }),
    ).toEqual({ ok: false, reason: 'lost' })
    const second = queue.claimNext('worker-a', 60_000)
    expect(second.kind === 'claimed' && second.lease.attemptNumber).toBe(2)
    expect(queue.listAttempts(jobId).map((a) => a.number)).toEqual([1, 2])
    expect(consistencyProblems(queue, clock)).toEqual([])
  })
})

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

describe('lease recovery', () => {
  test('an expired lease goes back to queued, and to failed on the last attempt', async () => {
    const { jobId } = await insertQueuedJob(queue)
    for (let attempt = 1; attempt <= 3; attempt++) {
      const claim = queue.claimNext('worker-a', 1000)
      expect(claim.kind).toBe('claimed')
      clock += 1000
      const report = queue.reconcile()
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
    const report = queue.reconcile()
    expect(report.attemptLimitFailed).toEqual([jobId])
    expect(queue.getJob(jobId)).toMatchObject({ state: 'failed', error_code: 'internal_error' })
    expect(consistencyProblems(queue, clock)).toEqual([])
  })

  test('a live lease is left alone', async () => {
    const { jobId } = await insertQueuedJob(queue)
    queue.claimNext('worker-a', 1000)
    clock += 999
    expect(queue.reconcile().leasesRequeued).toEqual([])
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
    queue.reconcile(clock, { abandonedGraceMs: 10_000 })
    expect(existsSync(join(root, 'scratch', 'half.bin'))).toBe(true)
    clock += 10_000
    const report = queue.reconcile(clock, { abandonedGraceMs: 10_000 })
    expect(existsSync(root)).toBe(false)
    expect(report.reclaimedBytes).toBe('half written'.length)
    expect(consistencyProblems(queue, clock, 10_000)).toEqual([])
  })
})

describe('abandoned uploads', () => {
  test('an upload past its expiry becomes expired and its staging files go', () => {
    const { jobId, fileIds } = insertUploadingJob(queue, { expiresAt: clock, parts: ['abc', 'de'] })
    const live = insertUploadingJob(queue, { expiresAt: clock + 1 })
    const report = queue.reconcile()
    expect(report.uploadsExpired).toEqual([jobId])
    expect(report.reclaimedBytes).toBe(5)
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
    let report = queue.reconcile()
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
    report = queue.reconcile()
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
    const sourceBytes = 'source bytes'.length
    const recordedBytes = 'model'.length + 'log line'.length + '{}'.length
    const unrecordedBytes = 'scratch scratch'.length + 'source copy'.length + '{"r":1}'.length
    const report = queue.reconcile()
    expect(report.reclaimedBytes).toBe(
      sourceBytes +
        recordedBytes +
        unrecordedBytes +
        (recordedBytes + unrecordedBytes) +
        unrecordedBytes,
    )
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
    expect(isQuiet(queue.reconcile())).toBe(true)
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
    const report = queue.reconcile()
    expect(report.removedFiles).toBe(0)
    expect(walkFiles(queue.root)).toEqual(before)
    expect(queue.getJob(queuedId)!.state).toBe('queued')
    expect(queue.getJob(uploading.jobId)!.state).toBe('uploading')
  })
})

describe('recorded files missing on disk', () => {
  test('a queued job whose source is gone is failed with manifest_mismatch', async () => {
    const { jobId, fileIds } = await insertQueuedJob(queue)
    unlinkSync(sourcePath(queue.root, jobId, fileIds[0]!))
    const report = queue.reconcile()
    expect(report.missingFiles).toEqual(fileIds)
    expect(report.jobsFailedForMissingFiles).toEqual([jobId])
    expect(queue.getJob(jobId)).toMatchObject({ state: 'failed', error_code: 'manifest_mismatch' })
    // No attempt was recorded, because none ran.
    expect(queue.listAttempts(jobId)).toEqual([])
    expect(isQuiet(queue.reconcile())).toBe(true)
  })

  test('a review candidate whose output is gone is failed; a changed size counts as missing', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const lease = finishAttempt(jobId)
    writeFileSync(
      join(attemptDir(queue.root, jobId, lease.attemptId), 'output', 'model.glb'),
      'longer model',
    )
    const report = queue.reconcile()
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
    queue.reconcile()
    expect(queue.getJob(jobId)!.state).toBe('failed')
    expect(existsSync(path)).toBe(false)
    expect(readFileSync(join(outside, 'same-size'), 'utf8')).toBe('source bytes')
  })
})

describe('orphans and links', () => {
  test('a job directory with no row is removed after the grace period; unknown names are only reported', () => {
    const orphan = jobDir(queue.root, 'f'.repeat(32))
    mkdirSync(join(orphan, 'source'), { recursive: true })
    writeFileSync(join(orphan, 'source', 'x'), 'orphaned')
    mkdirSync(join(queue.root, 'Not-An-Id'))
    const mtime = lstatSync(orphan).mtimeMs
    let report = queue.reconcile(mtime + 1000, { orphanGraceMs: 2000 })
    expect(existsSync(orphan)).toBe(true)
    report = queue.reconcile(mtime + 2000, { orphanGraceMs: 2000 })
    expect(existsSync(orphan)).toBe(false)
    expect(report.reclaimedBytes).toBe('orphaned'.length)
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
    const report = queue.reconcile(clock, { orphanGraceMs: 0 })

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
      const report = queue.reconcile()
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
    const first = queue.reconcile(clock, { orphanGraceMs: 0 })
    expect(isQuiet(first)).toBe(false)
    const second = queue.reconcile(clock, { orphanGraceMs: 0 })
    expect(second).toMatchObject({ removedFiles: 0, removedDirs: 0, reclaimedBytes: 0 })
    expect(isQuiet(second)).toBe(true)
    expect(consistencyProblems(queue, clock)).toEqual([])
    expect(queue.getJob(c.jobId)!.state).toBe('queued')
  })
})

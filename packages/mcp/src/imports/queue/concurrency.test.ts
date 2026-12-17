import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attemptDir, jobDir } from '../contract'
import { isQuiet } from './housekeeping'
import type { ImportQueue } from './store'
import {
  consistencyProblems,
  insertQueuedJob,
  insertUploadingJob,
  makeBarrier,
  openQueue,
  runChild,
  setJobState,
  tempDir,
} from './test-support/fixtures'

// Separate processes on a shared machine: generous limits, hooks included.
setDefaultTimeout(120_000)

/**
 * Housekeeping in one process while another claims, writes, completes and cancels, and two
 * housekeepers at once. Each process has its own SQLite connection.
 */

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

const parse = (stdout: string) => JSON.parse(stdout.trim().split('\n').at(-1)!)

describe('reconcile against a worker in another process', () => {
  test('claims, completes and cancels never lose a live directory or a recorded file', async () => {
    for (let i = 0; i < 30; i++) await insertQueuedJob(queue)
    const barrier = makeBarrier(dir)
    const child = runChild('churn', {
      databasePath,
      barrier: barrier.dir,
      maxRunning: 64,
      rounds: 30,
    })
    await barrier.release(1)
    let done = false
    let runs = 0
    const errors: string[] = []
    void child.then(() => {
      done = true
    })
    while (!done) {
      // Past every orphan grace, so only rows protect what the other process is writing.
      const report = await queue.reconcile(Date.now(), { orphanGraceMs: 0 })
      errors.push(...report.errors)
      runs += 1
      await new Promise((r) => setTimeout(r, 5))
    }
    const result = await child
    expect(result.code, result.stderr).toBe(0)
    const { completed, cancelled } = parse(result.stdout)
    expect(completed + cancelled).toBe(30)
    expect(runs).toBeGreaterThan(1)
    expect(errors).toEqual([])
    await queue.reconcile(Date.now(), { orphanGraceMs: 0 })
    expect(consistencyProblems(queue, Date.now())).toEqual([])
    // Every completed attempt still has its recorded output.
    const present = queue.db
      .query(`SELECT count(*) AS n FROM import_files WHERE role = 'output' AND state = 'present'`)
      .get() as { n: number }
    expect(present.n).toBe(completed)
  }, 120_000)
})

describe('two reconcilers at once', () => {
  test('they agree: everything is done once, nothing is reported twice as an error', async () => {
    const now = Date.now()
    // Work for every pass: an expired lease, an expired upload, a finished job past retention,
    // published jobs to clean, an orphan directory, unrecorded attempt files.
    const leased = await insertQueuedJob(queue)
    const claim = queue.claimNext('gone-worker', 1000)
    if (claim.kind !== 'claimed') throw new Error()
    mkdirSync(join(attemptDir(queue.root, leased.jobId, claim.lease.attemptId), 'scratch'), {
      recursive: true,
    })
    insertUploadingJob(queue, { expiresAt: now - 1, parts: ['a', 'bb', 'ccc'] })
    for (let i = 0; i < 10; i++) {
      const { jobId } = await insertQueuedJob(queue, {
        files: [
          { path: 'a.blend', content: 'a' },
          { path: 'tex/b.png', role: 'dependency', content: 'b' },
        ],
      })
      setJobState(queue, jobId, i % 2 ? 'published' : 'failed', now - 2 * 86_400_000, now - 1)
    }
    const orphan = jobDir(queue.root, 'f'.repeat(32))
    mkdirSync(join(orphan, 'source'), { recursive: true })
    writeFileSync(join(orphan, 'source', 'x'), 'orphan')

    const at = now + 60 * 60_000 // past the lease and the abandoned-attempt grace
    const barrier = makeBarrier(dir)
    const children = [0, 1].map(() =>
      runChild('reconcile', {
        databasePath,
        barrier: barrier.dir,
        now: at,
        options: { orphanGraceMs: 0 },
      }),
    )
    await barrier.release(2)
    const results = await Promise.all(children)
    for (const r of results) expect(r.code, r.stderr).toBe(0)
    const reports = results.map((r) => parse(r.stdout))
    for (const report of reports) expect(report.errors).toEqual([])
    // Each change was made by exactly one of them.
    const both = (key: string) => reports.flatMap((r) => r[key] as string[])
    expect(both('leasesRequeued')).toEqual([leased.jobId])
    expect(both('uploadsExpired')).toHaveLength(1)
    expect(both('finishedExpired')).toHaveLength(5)
    expect(isQuiet(await queue.reconcile(at, { orphanGraceMs: 0 }))).toBe(true)
    expect(consistencyProblems(queue, at)).toEqual([])
  }, 120_000)
})

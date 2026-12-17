import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import type { ImportQueue } from './store'
import {
  consistencyProblems,
  insertQueuedJob,
  openQueue,
  runChild,
  tempDir,
} from './test-support/fixtures'

// Separate Bun processes, each with its own SQLite connection, released at the same instant.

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

describe('claims across processes', () => {
  test('eight processes claim one job at the same instant: exactly one wins', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const startAt = Date.now() + 4000
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        runChild('claim', { databasePath, workerId: `claimer-${i}`, startAt, maxRunning: 8 }),
      ),
    )
    for (const r of results) expect(r.code, r.stderr).toBe(0)
    const outcomes = results.map((r) => parse(r.stdout))
    // Every process was ready and waiting before the shared instant, so all eight really raced.
    expect(outcomes.every((o) => o.waitedMs > 0)).toBe(true)
    const winners = outcomes.filter((o) => o.kind === 'claimed')
    expect(winners).toHaveLength(1)
    expect(winners[0].jobId).toBe(jobId)
    expect(outcomes.filter((o) => o.kind === 'empty')).toHaveLength(7)
    expect(queue.listAttempts(jobId)).toHaveLength(1)
    expect(queue.getJob(jobId)!.attempt_count).toBe(1)
  }, 30_000)

  test('with the default single slot, one of eight claimers runs even with eight jobs queued', async () => {
    for (let i = 0; i < 8; i++) await insertQueuedJob(queue)
    const startAt = Date.now() + 4000
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        runChild('claim', { databasePath, workerId: `claimer-${i}`, startAt, maxRunning: 1 }),
      ),
    )
    const kinds = results.map((r) => parse(r.stdout).kind).sort()
    expect(kinds).toEqual(['busy', 'busy', 'busy', 'busy', 'busy', 'busy', 'busy', 'claimed'])
    const running = queue.db
      .query(`SELECT count(*) AS n FROM import_jobs WHERE state = 'running'`)
      .get() as { n: number }
    expect(running.n).toBe(1)
  }, 30_000)

  test('six processes drain twenty jobs: each job is taken exactly once, with one attempt', async () => {
    const jobs: string[] = []
    for (let i = 0; i < 20; i++) jobs.push((await insertQueuedJob(queue)).jobId)
    const startAt = Date.now() + 4000
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        runChild('drain', { databasePath, workerId: `drainer-${i}`, startAt, maxRunning: 64 }),
      ),
    )
    for (const r of results) expect(r.code, r.stderr).toBe(0)
    expect(results.every((r) => parse(r.stdout).waitedMs > 0)).toBe(true)
    const taken = results.flatMap((r) => parse(r.stdout).taken as string[])
    expect(taken.sort()).toEqual([...jobs].sort())
    for (const jobId of jobs) {
      expect(queue.listAttempts(jobId).map((a) => a.number)).toEqual([1])
      expect(queue.getJob(jobId)!.state).toBe('failed')
    }
    expect(consistencyProblems(queue, Date.now())).toEqual([])
  }, 60_000)
})

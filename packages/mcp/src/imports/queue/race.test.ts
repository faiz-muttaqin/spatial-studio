import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'
import type { ImportQueue } from './store'
import {
  consistencyProblems,
  insertQueuedJob,
  makeBarrier,
  openQueue,
  runChild,
  tempDir,
} from './test-support/fixtures'

// Separate processes on a shared machine: generous limits, hooks included.
setDefaultTimeout(120_000)

// Separate Bun processes, each with its own SQLite connection, held at a barrier until every one
// of them is ready, then released together; no fixed start time, so a slow machine only waits.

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

async function race(command: string, count: number, extra: (i: number) => Record<string, unknown>) {
  const barrier = makeBarrier(dir)
  const children = Array.from({ length: count }, (_, i) =>
    runChild(command, { databasePath, barrier: barrier.dir, ...extra(i) }),
  )
  await barrier.release(count)
  const results = await Promise.all(children)
  for (const r of results) expect(r.code, r.stderr).toBe(0)
  return results.map((r) => parse(r.stdout))
}

describe('claims across processes', () => {
  test('eight processes claim one job at the same instant: exactly one wins', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const outcomes = await race('claim', 8, (i) => ({ workerId: `claimer-${i}`, maxRunning: 8 }))
    const winners = outcomes.filter((o) => o.kind === 'claimed')
    expect(winners).toHaveLength(1)
    expect(winners[0].jobId).toBe(jobId)
    expect(outcomes.filter((o) => o.kind === 'empty')).toHaveLength(7)
    expect(queue.listAttempts(jobId)).toHaveLength(1)
    expect(queue.getJob(jobId)!.attempt_count).toBe(1)
  }, 120_000)

  test('with the default single slot, one of eight claimers runs even with eight jobs queued', async () => {
    for (let i = 0; i < 8; i++) await insertQueuedJob(queue)
    const outcomes = await race('claim', 8, (i) => ({ workerId: `claimer-${i}`, maxRunning: 1 }))
    expect(outcomes.map((o) => o.kind).sort()).toEqual([
      'busy',
      'busy',
      'busy',
      'busy',
      'busy',
      'busy',
      'busy',
      'claimed',
    ])
    const running = queue.db
      .query(`SELECT count(*) AS n FROM import_jobs WHERE state = 'running'`)
      .get() as { n: number }
    expect(running.n).toBe(1)
  }, 120_000)

  test('six processes drain twenty jobs: each job is taken exactly once, with one attempt', async () => {
    const jobs: string[] = []
    for (let i = 0; i < 20; i++) jobs.push((await insertQueuedJob(queue)).jobId)
    const outcomes = await race('drain', 6, (i) => ({ workerId: `drainer-${i}`, maxRunning: 64 }))
    const taken = outcomes.flatMap((o) => o.taken as string[])
    expect(taken.sort()).toEqual([...jobs].sort())
    for (const jobId of jobs) {
      expect(queue.listAttempts(jobId).map((a) => a.number)).toEqual([1])
      expect(queue.getJob(jobId)!.state).toBe('failed')
    }
    expect(consistencyProblems(queue, Date.now())).toEqual([])
  }, 120_000)
})

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { attemptDir, jobDir } from '../contract'
import { isQuiet } from './housekeeping'
import { newTally, pruneManaged, removeIfEmpty, removeManaged } from './safe-fs'
import type { ImportQueue, ImportStep } from './store'
import {
  insertQueuedJob,
  openQueue,
  setJobState,
  tempDir,
  walkFiles,
} from './test-support/fixtures'

let dir: string
let cleanup: () => void
let outside: string
let swap: ((step: ImportStep, detail?: string) => void) | null
let queue: ImportQueue

beforeEach(async () => {
  ;({ dir, cleanup } = tempDir())
  outside = join(dir, 'outside')
  mkdirSync(join(outside, 'deeper'), { recursive: true })
  writeFileSync(join(outside, 'canary.txt'), 'must survive')
  writeFileSync(join(outside, 'deeper', 'canary.txt'), 'must survive')
  swap = null
  queue = await openQueue(join(dir, 'scenes.db'), {
    onStep: (step, detail) => swap?.(step, detail),
  })
})

afterEach(() => {
  queue.close()
  cleanup()
})

/** Swaps the directory at `path` for a link to `outside`, as a live writer racing the sweep would. */
function swapForLink(path: string) {
  renameSync(path, `${path}-moved`)
  symlinkSync(outside, path)
}

/** A finished attempt with nested files, as a converter would leave it. */
function attemptWithFiles(jobId: string): string {
  const claim = queue.claimNext('worker-a', 60_000)
  if (claim.kind !== 'claimed') throw new Error('claim failed')
  const root = attemptDir(queue.root, jobId, claim.lease.attemptId)
  mkdirSync(join(root, 'scratch', 'deeper'), { recursive: true })
  mkdirSync(join(root, 'output'), { recursive: true })
  writeFileSync(join(root, 'scratch', 'canary.txt'), 'scratch')
  writeFileSync(join(root, 'scratch', 'deeper', 'canary.txt'), 'scratch')
  writeFileSync(join(root, 'output', 'model.glb'), 'model')
  return root
}

describe('a directory swapped for a link after it was checked', () => {
  test('while being removed: nothing outside is touched, and the next run finishes', async () => {
    const { jobId } = await insertQueuedJob(queue)
    attemptWithFiles(jobId)
    queue.cancel(jobId)
    let swapped = 0
    swap = (step, detail) => {
      // The first directory opened and checked inside the tombstone, just before it is listed.
      if (step === 'reconcile:removal-verified' && detail && swapped++ === 0) swapForLink(detail)
    }
    const report = await queue.reconcile(Date.now() + 60 * 60_000)
    expect(swapped).toBeGreaterThan(0)
    expect(report.errors.some((e) => e.includes('replaced while being removed'))).toBe(true)
    expect(readFileSync(join(outside, 'canary.txt'), 'utf8')).toBe('must survive')
    expect(readFileSync(join(outside, 'deeper', 'canary.txt'), 'utf8')).toBe('must survive')
    swap = null
    const next = await queue.reconcile(Date.now() + 60 * 60_000)
    expect(next.errors).toEqual([])
    expect(existsSync(jobDir(queue.root, jobId))).toBe(false)
    expect(walkFiles(outside).length).toBe(2)
    expect(isQuiet(await queue.reconcile(Date.now() + 60 * 60_000))).toBe(true)
  })

  test('while being pruned: nothing outside is touched', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const root = attemptWithFiles(jobId)
    const lease = queue.listAttempts(jobId)[0]!
    queue.db
      .query(
        `INSERT INTO import_files (id, job_id, attempt_id, role, manifest_path, bytes, sha256, state,
           created_at, updated_at)
         VALUES (?, ?, ?, 'output', ?, 5, ?, 'present', 0, 0)`,
      )
      .run('b'.repeat(32), jobId, lease.id, `attempts/${lease.id}/output/model.glb`, 'c'.repeat(64))
    setJobState(queue, jobId, 'review_ready', undefined, Date.now() + 86_400_000)
    queue.db
      .query(`UPDATE import_attempts SET state = 'succeeded', finished_at = 1 WHERE id = ?`)
      .run(lease.id)
    swap = (step, detail) => {
      if (step === 'reconcile:removal-verified' && detail === root) swapForLink(detail)
    }
    const report = await queue.reconcile()
    expect(report.errors.some((e) => e.includes('replaced while being pruned'))).toBe(true)
    expect(walkFiles(outside).map((p) => readFileSync(p, 'utf8'))).toEqual([
      'must survive',
      'must survive',
    ])
  })
})

describe('another reconciler got there first', () => {
  test('a job directory it removes while this sweep is inside it is not reported', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const job = jobDir(queue.root, jobId)
    // The sweep lists the job, then removes this before it reaches the source: at that moment
    // the other reconciler removes the whole job directory.
    mkdirSync(join(job, 'attempts', 'leftover'), { recursive: true })
    let removedJob = false
    swap = (step) => {
      if (step !== 'reconcile:removing' || removedJob) return
      removedJob = true
      rmSync(job, { recursive: true, force: true })
    }
    const report = await queue.reconcile()
    expect(removedJob).toBe(true)
    expect(report.errors).toEqual([])
  })

  test('a link in place of the job directory is still reported, and nothing behind it is touched', () => {
    const root = join(dir, 'root')
    mkdirSync(root)
    symlinkSync(outside, join(root, 'job'))
    const tally = newTally()
    pruneManaged(root, join(root, 'job', 'deeper'), new Set(), tally)
    expect(tally.errors).toEqual(['job/deeper: reached through a link; left alone'])
    expect(walkFiles(outside).length).toBe(2)
  })
})

describe('removal', () => {
  test('a read-only tree (staged input) goes, its modes changed only through descriptors', () => {
    const root = join(dir, 'root')
    const input = join(root, 'job', 'input')
    mkdirSync(join(input, 'textures'), { recursive: true })
    writeFileSync(join(input, 'a.blend'), 'a')
    writeFileSync(join(input, 'textures', 'b.png'), 'b')
    chmodSync(join(input, 'textures', 'b.png'), 0o440)
    chmodSync(join(input, 'textures'), 0o550)
    chmodSync(join(input, 'a.blend'), 0o440)
    chmodSync(input, 0o550)
    const tally = newTally()
    removeManaged(root, input, tally)
    expect(tally.errors).toEqual([])
    expect(existsSync(input)).toBe(false)
    expect(tally.removedFiles).toBe(2)
    expect(walkFiles(join(root, 'job'))).toEqual([])
  })

  test('a tombstone left by a crash is emptied by the next full sweep', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const leftovers = [
      join(queue.root, '.removing-0123456789abcdef'),
      join(jobDir(queue.root, jobId), '.removing-fedcba9876543210'),
    ]
    for (const tomb of leftovers) {
      mkdirSync(join(tomb, 'half', 'deeper'), { recursive: true, mode: 0o700 })
      writeFileSync(join(tomb, 'half', 'deeper', 'f'), 'x')
      symlinkSync(outside, join(tomb, 'half', 'link'))
    }
    const report = await queue.reconcile()
    expect(report.errors).toEqual([])
    for (const tomb of leftovers) expect(existsSync(tomb)).toBe(false)
    expect(walkFiles(outside).length).toBe(2)
  })

  test('"remove if empty" never removes a directory something was just created in', () => {
    const root = join(dir, 'root')
    mkdirSync(join(root, 'attempts', 'a'), { recursive: true })
    const tally = newTally()
    removeIfEmpty(root, join(root, 'attempts'), tally)
    expect(existsSync(join(root, 'attempts', 'a'))).toBe(true)
    removeIfEmpty(root, join(root, 'attempts', 'a'), tally)
    expect(existsSync(join(root, 'attempts', 'a'))).toBe(false)
    symlinkSync(outside, join(root, 'link'))
    removeIfEmpty(root, join(root, 'link'), tally)
    expect(existsSync(join(outside, 'canary.txt'))).toBe(true)
    expect(tally.errors).toEqual([])
  })
})

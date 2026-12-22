import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROCESS_LIMIT_MAXIMA } from '@pascal-app/core/import-contract'
import { attemptDir, jobDir, sourcePath } from '../contract'
import type { ImportQueue, ImportStep } from '../queue/store'
import {
  consistencyProblems,
  GIT_SHA,
  insertQueuedJob,
  openQueue,
  runChild,
  tempDir,
  walkFiles,
} from '../queue/test-support/fixtures'
import { cannedRunner, MODEL_BYTES, processRunner } from '../queue/test-support/runners'
import { AttemptFailure, stageInput, verifiedManifest } from './attempt'
import { ImportWorker, type RunOnceResult } from './loop'
import {
  CONVERSION_SETTING,
  type ConverterRunner,
  conversionSetting,
  REFUSING_RUNNER,
  selectRunner,
} from './runner'
import { LOG_WALK_LIMITS } from './supervisor'

// Separate processes on a shared machine: generous limits, hooks included.
setDefaultTimeout(120_000)

const HANG = fileURLToPath(new URL('../queue/test-support/hang-converter.ts', import.meta.url))
const FORK_EXIT = fileURLToPath(
  new URL('../queue/test-support/fork-exit-converter.ts', import.meta.url),
)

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

const worker = (
  runner: ConverterRunner,
  extra: Partial<ConstructorParameters<typeof ImportWorker>[0]> = {},
) => new ImportWorker({ queue, runner, applicationGitSha: GIT_SHA, leaseMs: 60_000, ...extra })

const ran = (result: RunOnceResult) => {
  if (result.kind !== 'ran') throw new Error(`expected an attempt, got ${result.kind}`)
  return result
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(condition: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** Waits for the hanging converter to record its two pids, then returns them. */
async function hangingPids(jobId: string): Promise<{ parent: number; child: number }> {
  let file = ''
  await waitFor(() => {
    const attempt = queue.listAttempts(jobId).at(-1)
    file = attempt ? join(attemptDir(queue.root, jobId, attempt.id), 'scratch', 'pids.json') : ''
    return Boolean(file) && existsSync(file)
  })
  return JSON.parse(readFileSync(file, 'utf8'))
}

describe('conversion stays disabled', () => {
  test('the dry loop moves a job queued → running → failed(isolation_unavailable)', async () => {
    const { jobId, fileIds } = await insertQueuedJob(queue)
    const seen: string[] = [queue.getJob(jobId)!.state]
    let inputDuringPreflight: string[] | null = null
    const onStep = (step: ImportStep) => {
      if (step === 'attempt:running') {
        seen.push(queue.getJob(jobId)!.state)
        const attempt = queue.listAttempts(jobId)[0]!
        inputDuringPreflight = readdirSync(join(attemptDir(queue.root, jobId, attempt.id), 'input'))
      }
    }
    const result = ran(await worker(REFUSING_RUNNER, { onStep }).runOnce())
    seen.push(queue.getJob(jobId)!.state)
    expect(seen).toEqual(['queued', 'running', 'failed'])
    expect(result.completed).toBe(true)
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'isolation_unavailable' })
    // Nothing of the user's was staged: the refusal comes before any input is copied.
    expect(inputDuringPreflight).toEqual([])
    const job = queue.getJob(jobId)!
    expect(job.error_code).toBe('isolation_unavailable')
    expect(job.error_detail).toContain('isolation gate')
    expect(queue.listAttempts(jobId)).toMatchObject([
      { number: 1, state: 'failed', failure_code: 'isolation_unavailable' },
    ])
    expect(queue.listAttempts(jobId)[0]!.finished_at).not.toBeNull()
    // The attempt directory is gone; the verified source is untouched.
    expect(existsSync(join(jobDir(queue.root, jobId), 'attempts'))).toBe(false)
    expect(readFileSync(sourcePath(queue.root, jobId, fileIds[0]!), 'utf8')).toBe('source bytes')
    expect(consistencyProblems(queue, Date.now())).toEqual([])
  })

  test('the loop started and stopped, as a deployment would run it', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const loop = worker(REFUSING_RUNNER, { pollMs: 20 })
    loop.start()
    await waitFor(() => queue.getJob(jobId)!.state === 'failed')
    await loop.stop()
    expect(queue.getJob(jobId)!.error_code).toBe('isolation_unavailable')
  })

  test('the setting is off by default, and off selects the refusing runner', () => {
    expect(conversionSetting({})).toBe('disabled')
    expect(conversionSetting({ [CONVERSION_SETTING]: 'disabled' })).toBe('disabled')
    expect(() => conversionSetting({ [CONVERSION_SETTING]: 'yes' })).toThrow()
    expect(selectRunner('disabled')).toBe(REFUSING_RUNNER)
  })

  test('limits above the contract maxima are refused', () => {
    expect(() =>
      worker(REFUSING_RUNNER, { limits: { ...PROCESS_LIMIT_MAXIMA, wallTimeMs: 300_001 } }),
    ).toThrow()
  })
})

describe('the loop keeps working', () => {
  test('the refusing runner is not held up by a full disk', async () => {
    const full = await openQueue(databasePath, { freeBytes: () => 0 })
    const { jobId } = await insertQueuedJob(full)
    const result = ran(
      await new ImportWorker({
        queue: full,
        runner: REFUSING_RUNNER,
        applicationGitSha: GIT_SHA,
      }).runOnce(),
    )
    expect(result.outcome).toMatchObject({ code: 'isolation_unavailable' })
    expect(full.getJob(jobId)!.state).toBe('failed')
    full.close()
  })

  test('a reconcile that throws, or reports errors, does not stop claims', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const reconcile = queue.reconcile.bind(queue)
    queue.reconcile = async () => {
      throw new Error('database or disk is full')
    }
    const errors: unknown[] = []
    const loop = worker(REFUSING_RUNNER, {
      pollMs: 10,
      reconcileEveryMs: 0,
      onError: (e) => errors.push(e),
    })
    loop.start()
    await waitFor(() => queue.getJob(jobId)!.state === 'failed')
    await loop.stop()
    queue.reconcile = reconcile
    expect(errors.length).toBeGreaterThan(0)
    expect(queue.getJob(jobId)!.error_code).toBe('isolation_unavailable')
  })

  test('a clock that steps back does not stop housekeeping', async () => {
    let clock = Date.now()
    const stepped = await openQueue(databasePath, { now: () => clock })
    let runs = 0
    const loop = new ImportWorker({
      queue: stepped,
      runner: REFUSING_RUNNER,
      applicationGitSha: GIT_SHA,
      pollMs: 10,
      reconcileEveryMs: 60_000,
      onReconcile: () => {
        runs += 1
      },
    })
    loop.start()
    await waitFor(() => runs === 1)
    clock -= 60 * 60_000
    await waitFor(() => runs === 2)
    await loop.stop()
    stepped.close()
  })
})

describe('before the runner is asked', () => {
  test('a manifest hash that does not match the recorded files fails with manifest_mismatch', async () => {
    const { jobId } = await insertQueuedJob(queue)
    queue.db
      .query('UPDATE import_jobs SET manifest_sha256 = ? WHERE id = ?')
      .run('0'.repeat(64), jobId)
    const result = ran(await worker(REFUSING_RUNNER).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'manifest_mismatch' })
  })

  test('an unknown profile fails with request_invalid', async () => {
    await insertQueuedJob(queue, { profile: 'maximum-detail' })
    const result = ran(await worker(REFUSING_RUNNER).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'request_invalid' })
  })
})

describe('result collection (test runners; no converter runs)', () => {
  test('a log directory over the entry limit fails without recording outputs', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const canned = cannedRunner('succeed')
    const manyEntries: ConverterRunner = {
      ...canned,
      async start(request, roots, limits) {
        const started = await canned.start(request, roots, limits)
        // Directories count toward the walk bound without hitting the separate file limit.
        for (let i = 0; i < LOG_WALK_LIMITS.maxEntries; i++)
          mkdirSync(join(roots.attemptRoot, 'logs', `directory-${i}`))
        return started
      },
    }
    const result = ran(await worker(manyEntries).runOnce())
    expect(result.outcome).toMatchObject({
      status: 'failed',
      code: 'resource_limit_exceeded',
      detail: `logs hold more than ${LOG_WALK_LIMITS.maxEntries} entries`,
    })
    expect(queue.listFiles(jobId).filter((file) => file.role === 'output')).toEqual([])
    expect(consistencyProblems(queue, Date.now())).toEqual([])
  })

  test('success: outputs, report and logs recorded; input staged read-only at manifest paths', async () => {
    const { jobId } = await insertQueuedJob(queue, {
      files: [
        { path: 'scene.blend', content: 'blend' },
        { path: 'textures/wood.png', role: 'dependency', content: 'png' },
      ],
    })
    const canned = cannedRunner('succeed')
    let staged: Record<string, number> = {}
    const inspecting: ConverterRunner = {
      ...canned,
      async start(request, roots, limits) {
        for (const path of walkFiles(roots.inputRoot))
          staged[path.slice(roots.inputRoot.length + 1)] = lstatSync(path).mode & 0o777
        staged['.'] = lstatSync(roots.inputRoot).mode & 0o777
        staged.textures = lstatSync(join(roots.inputRoot, 'textures')).mode & 0o777
        return canned.start(request, roots, limits)
      },
    }
    const result = ran(await worker(inspecting).runOnce())
    expect(staged).toEqual({
      '.': 0o550,
      'scene.blend': 0o440,
      textures: 0o550,
      'textures/wood.png': 0o440,
    })
    expect(result.outcome.status).toBe('review_ready')
    expect(queue.getJob(jobId)!.state).toBe('review_ready')
    const attempt = queue.listAttempts(jobId)[0]!
    expect(attempt).toMatchObject({ state: 'succeeded', route: 'blender' })
    const root = attemptDir(queue.root, jobId, attempt.id)
    expect(walkFiles(root).map((p) => p.slice(root.length + 1))).toEqual([
      'logs/converter.log',
      'output/model.glb',
      'result.json',
      'review.json',
    ])
    expect(new Uint8Array(readFileSync(join(root, 'output', 'model.glb')))).toEqual(MODEL_BYTES)
    expect(
      queue
        .listFiles(jobId)
        .filter((f) => f.attempt_id)
        .map((f) => f.role)
        .sort(),
    ).toEqual(['log', 'output', 'report', 'report'])
    expect(consistencyProblems(queue, Date.now())).toEqual([])
  })

  const failures = [
    ['fail', 'unsupported_format'],
    ['crash', 'converter_crashed'],
    ['exit-0-no-result', 'converter_output_invalid'],
    ['wrong-hash', 'converter_output_invalid'],
    ['symlink-output', 'converter_output_invalid'],
    ['logs-over-limit', 'resource_limit_exceeded'],
    // A crash is a crash whatever result.json holds, even half-written garbage.
    ['crash-with-garbage', 'converter_crashed'],
    // result.json must be a regular file: a link to a file outside is never read.
    ['result-symlink', 'converter_output_invalid'],
    // The log walk is bounded: ten levels of directories is past its depth limit.
    ['deep-logs', 'resource_limit_exceeded'],
  ] as const
  for (const [mode, code] of failures)
    test(`${mode} → ${code}`, async () => {
      const outside = join(dir, 'outside.glb')
      writeFileSync(outside, MODEL_BYTES)
      const { jobId } = await insertQueuedJob(queue)
      const result = ran(await worker(cannedRunner(mode, { outside })).runOnce())
      expect(result.outcome).toMatchObject({ status: 'failed', code })
      expect(queue.getJob(jobId)).toMatchObject({ state: 'failed', error_code: code })
      // Never an output recorded on failure, and nothing outside touched.
      expect(queue.listFiles(jobId).filter((f) => f.role === 'output')).toEqual([])
      expect(new Uint8Array(readFileSync(outside))).toEqual(MODEL_BYTES)
      expect(consistencyProblems(queue, Date.now())).toEqual([])
    })

  test('a log name the queue cannot record is left out, not a reason to fail', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const result = ran(await worker(cannedRunner('odd-log-name')).runOnce())
    expect(result).toMatchObject({ completed: true, outcome: { status: 'review_ready' } })
    expect(
      queue
        .listFiles(jobId)
        .filter((f) => f.role === 'log')
        .map((f) => f.manifest_path!.split('/').at(-1)),
    ).toEqual(['converter.log'])
    expect(consistencyProblems(queue, Date.now())).toEqual([])
  })

  test('a source changed on disk after verification is caught while staging', async () => {
    const { jobId, fileIds } = await insertQueuedJob(queue)
    const path = sourcePath(queue.root, jobId, fileIds[0]!)
    chmodSync(path, 0o640)
    writeFileSync(path, 'SOURCE BYTES')
    const result = ran(await worker(cannedRunner('succeed')).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'manifest_mismatch' })
  })

  test('staging refuses a directory component that is a link', async () => {
    const { jobId } = await insertQueuedJob(queue, {
      files: [
        { path: 'a.blend', content: 'a' },
        { path: 'textures/b.png', role: 'dependency', content: 'b' },
      ],
    })
    const job = queue.getJob(jobId)!
    const files = queue.listFiles(jobId)
    const manifest = await verifiedManifest(job, files)
    const attemptId = 'a'.repeat(32)
    const input = join(attemptDir(queue.root, jobId, attemptId), 'input')
    const outside = join(dir, 'outside')
    mkdirSync(input, { recursive: true })
    mkdirSync(outside)
    symlinkSync(outside, join(input, 'textures'))
    const error = await stageInput(queue.root, jobId, attemptId, manifest, files).catch((e) => e)
    expect(error).toBeInstanceOf(AttemptFailure)
    expect(readdirSync(outside)).toEqual([])
  })
})

describe('preflight', () => {
  test('a preflight that never answers fails the attempt with isolation_unavailable', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const hanging: ConverterRunner = {
      ...REFUSING_RUNNER,
      preflight: () => new Promise(() => {}),
    }
    const result = ran(await worker(hanging, { preflightTimeoutMs: 200 }).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'isolation_unavailable' })
    expect(queue.getJob(jobId)!.state).toBe('failed')
  })

  test('a cancel that arrives during the preflight starts nothing and stages nothing', async () => {
    const { jobId } = await insertQueuedJob(queue)
    let started = false
    let staged: string[] = []
    const canned = cannedRunner('succeed')
    const runner: ConverterRunner = {
      ...canned,
      async preflight(roots, limits) {
        queue.cancel(jobId)
        await new Promise((r) => setTimeout(r, 50))
        staged = readdirSync(roots.inputRoot)
        return canned.preflight(roots, limits)
      },
      async start(...args) {
        started = true
        return canned.start(...args)
      },
    }
    const result = ran(await worker(runner).runOnce())
    expect(result).toMatchObject({ completed: false, refusal: 'cancelled' })
    expect(started).toBe(false)
    expect(staged).toEqual([])
    expect(queue.getJob(jobId)!.state).toBe('cancelled')
  })
})

describe('the lease is checked again before the converter starts', () => {
  test('a lease lost during the preflight starts nothing', async () => {
    const { jobId } = await insertQueuedJob(queue)
    let started = false
    const canned = cannedRunner('succeed')
    const runner: ConverterRunner = {
      ...canned,
      async preflight(roots, limits) {
        queue.db.query('UPDATE import_jobs SET lease_expires_at = 0 WHERE id = ?').run(jobId)
        return canned.preflight(roots, limits)
      },
      async start(...args) {
        started = true
        return canned.start(...args)
      },
    }
    const result = ran(await worker(runner, { heartbeatMs: 60_000 }).runOnce())
    expect(started).toBe(false)
    expect(result.completed).toBe(false)
  })
})

describe('wall time and cancellation stop the whole process tree', () => {
  test('a normal exit still stops what the converter left running', async () => {
    const { jobId } = await insertQueuedJob(queue)
    let pids: { parent: number; child: number } | null = null
    const onStep = (step: ImportStep) => {
      if (step !== 'attempt:result-collected') return
      const attempt = queue.listAttempts(jobId)[0]!
      const file = join(attemptDir(queue.root, jobId, attempt.id), 'scratch', 'pids.json')
      pids = JSON.parse(readFileSync(file, 'utf8'))
    }
    const result = ran(await worker(processRunner(FORK_EXIT), { onStep }).runOnce())
    // It wrote no result, so the attempt fails; what matters is that its child is gone too.
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'converter_output_invalid' })
    expect(pids).not.toBeNull()
    await waitFor(() => !alive(pids!.parent) && !alive(pids!.child))
  }, 20_000)

  test('a stop that cannot be confirmed is not recorded as ended, and the directory stays', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const canned = cannedRunner('succeed')
    const stuck: ConverterRunner = {
      ...canned,
      async start() {
        return {
          exited: new Promise(() => {}),
          kill: async () => {
            throw new Error('process group survived SIGKILL')
          },
        }
      },
    }
    const result = ran(
      await worker(stuck, { limits: { ...PROCESS_LIMIT_MAXIMA, wallTimeMs: 300 } }).runOnce(),
    )
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'timeout', processEnded: false })
    const attempt = queue.listAttempts(jobId)[0]!
    expect(attempt).toMatchObject({ state: 'failed', failure_code: 'timeout', finished_at: null })
    expect(existsSync(attemptDir(queue.root, jobId, attempt.id))).toBe(true)
  }, 20_000)

  test('wall time: the converter and its child are killed, the attempt fails with timeout', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const run = worker(processRunner(HANG), {
      limits: { ...PROCESS_LIMIT_MAXIMA, wallTimeMs: 1500 },
      killGraceMs: 200,
    }).runOnce()
    const pids = await hangingPids(jobId)
    expect(alive(pids.parent) && alive(pids.child)).toBe(true)
    const result = ran(await run)
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'timeout' })
    await waitFor(() => !alive(pids.parent) && !alive(pids.child))
    expect(queue.getJob(jobId)!.state).toBe('failed')
  }, 20_000)

  test('cancel in the same process stops it at once', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const run = worker(processRunner(HANG), { killGraceMs: 200 }).runOnce()
    const pids = await hangingPids(jobId)
    expect(queue.cancel(jobId)).toEqual({ ok: true, from: 'running' })
    const result = ran(await run)
    expect(result).toMatchObject({ completed: false, refusal: 'cancelled' })
    await waitFor(() => !alive(pids.parent) && !alive(pids.child))
    const attempt = queue.listAttempts(jobId)[0]!
    expect(attempt.state).toBe('cancelled')
    expect(attempt.finished_at).not.toBeNull()
    // A cancelled ephemeral job keeps nothing on disk.
    expect(existsSync(jobDir(queue.root, jobId))).toBe(false)
    expect(consistencyProblems(queue, Date.now())).toEqual([])
  }, 20_000)

  test('cancel from another process is seen at the next heartbeat', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const run = worker(processRunner(HANG), { heartbeatMs: 100, killGraceMs: 200 }).runOnce()
    const pids = await hangingPids(jobId)
    const child = await runChild('cancel', { databasePath, jobId })
    expect(JSON.parse(child.stdout)).toEqual({ ok: true, from: 'running' })
    const result = ran(await run)
    expect(result).toMatchObject({ completed: false, refusal: 'cancelled' })
    await waitFor(() => !alive(pids.parent) && !alive(pids.child))
    expect(queue.getJob(jobId)!.state).toBe('cancelled')
  }, 20_000)

  test('a shutdown stops the converter and leaves the job to its lease', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const loop = worker(processRunner(HANG), {
      killGraceMs: 200,
      pollMs: 20,
      leaseMs: 1000,
      heartbeatMs: 100,
    })
    loop.start()
    const pids = await hangingPids(jobId)
    await loop.stop()
    await waitFor(() => !alive(pids.parent) && !alive(pids.child))
    expect(queue.getJob(jobId)!.state).toBe('running')
    expect((await queue.reconcile(Date.now() + 1000)).leasesRequeued).toEqual([jobId])
  }, 20_000)

  test('a lost lease stops the converter and its result is not recorded', async () => {
    const { jobId } = await insertQueuedJob(queue)
    const run = worker(processRunner(HANG), { heartbeatMs: 100, killGraceMs: 200 }).runOnce()
    const pids = await hangingPids(jobId)
    queue.db.query('UPDATE import_jobs SET lease_expires_at = 0 WHERE id = ?').run(jobId)
    const result = ran(await run)
    expect(result).toMatchObject({ completed: false, refusal: 'lost' })
    await waitFor(() => !alive(pids.parent) && !alive(pids.child))
    expect((await queue.reconcile()).leasesRequeued).toEqual([jobId])
    expect(queue.getJob(jobId)!.state).toBe('queued')
  }, 20_000)
})

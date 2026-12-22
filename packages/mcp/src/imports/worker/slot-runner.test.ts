import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROCESS_LIMIT_MAXIMA, type ProcessLimits } from '@pascal-app/core/import-contract'
import { REQUIRED_SELF_CHECKS } from '../../../../../tools/import-isolation-gate/lib.mjs'
import { attemptDir } from '../contract'
import type { ImportQueue } from '../queue/store'
import { GIT_SHA, insertQueuedJob, openQueue, tempDir } from '../queue/test-support/fixtures'
import { buildRequest, prepareAttemptDirectory, stageInput, verifiedManifest } from './attempt'
import { ImportWorker, type RunOnceResult } from './loop'
import type { AttemptRoots, ConverterRunner } from './runner'
import { aliveFifoName, IN_FILES, WORKER_SELF_CHECKS } from './slot/protocol'
import { createSlotRunner, type SlotRunnerOptions } from './slot-runner'

// Real worker processes on a shared machine: generous limits.
setDefaultTimeout(120_000)

const ENTRYPOINT = fileURLToPath(new URL('./slot/entrypoint.ts', import.meta.url))
const FAKE = fileURLToPath(new URL('./slot/test-support/fake-converter.ts', import.meta.url))
const START_AND_DIE = fileURLToPath(
  new URL('./slot/test-support/start-and-die.ts', import.meta.url),
)
const MODES = [
  'succeed',
  'exit-3',
  'sleep',
  'ignore-term',
  'big-logs',
  'many-log-entries',
  'big-result',
  'big-output',
  'link-output',
  'jam',
  'forge-status',
  'group-child',
  'fifo-log',
]

let dir: string
let cleanup: () => void
let queue: ImportQueue
let inDir: string
let outDir: string
let routes: string
const services: WorkerService[] = []

beforeEach(async () => {
  ;({ dir, cleanup } = tempDir('import-slot-'))
  queue = await openQueue(join(dir, 'scenes.db'))
  inDir = join(dir, 'slot-in')
  outDir = join(dir, 'slot-out')
  mkdirSync(inDir)
  mkdirSync(outDir)
  // One test route per fake mode, chosen by the primary file's extension, as `auto` would.
  routes = join(dir, 'routes.json')
  writeFileSync(
    routes,
    JSON.stringify({
      protocol: 1,
      routes: Object.fromEntries(
        MODES.map((m) => [m, { extensions: [`.${m}`], argv: [process.execPath, FAKE, m] }]),
      ),
    }),
  )
})

afterEach(async () => {
  for (const s of services.splice(0)) await s.stop()
  queue.close()
  cleanup()
})

interface WorkerService {
  generations: () => number
  stop: () => Promise<void>
}

/** The worker container and its restart policy: a new generation whenever the last one exits. */
function startWorkerService(): WorkerService {
  let child: ChildProcess | null = null
  let stopped = false
  let generations = 0
  const launch = () => {
    if (stopped) return
    generations += 1
    const args = ['--in', inDir, '--out', outDir, '--routes', routes, '--poll-ms', '25']
    child = spawn(process.execPath, [ENTRYPOINT, ...args, '--heartbeat-ms', '200'], {
      stdio: 'ignore',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    })
    child.once('exit', () => {
      child = null
      setTimeout(launch, 20)
    })
  }
  launch()
  const service = {
    generations: () => generations,
    stop: async () => {
      stopped = true
      const last = child
      if (!last) return
      const gone = new Promise((resolve) => last.once('exit', resolve))
      last.kill('SIGKILL')
      await gone
    },
  }
  services.push(service)
  return service
}

const runnerOptions = (extra: Partial<SlotRunnerOptions> = {}): SlotRunnerOptions => ({
  slot: { name: 'test', inDir, outDir },
  requiredChecks: ['slot-owner'],
  readyTimeoutMs: 10_000,
  confirmMarginMs: 5000,
  pollMs: 25,
  ...extra,
})

const worker = (
  runner: ConverterRunner,
  extra: Partial<ConstructorParameters<typeof ImportWorker>[0]> = {},
) =>
  new ImportWorker({
    queue,
    runner,
    applicationGitSha: GIT_SHA,
    leaseMs: 60_000,
    killGraceMs: 300,
    ...extra,
  })

const ran = (result: RunOnceResult) => {
  if (result.kind !== 'ran') throw new Error(`expected an attempt, got ${result.kind}`)
  return result
}

const job = (mode: string) =>
  insertQueuedJob(queue, {
    files: [{ path: `model.${mode}`, role: 'source', content: 'source bytes' }],
  })

const recorded = (result: ReturnType<typeof ran>) => result.outcome.files.map((f) => f.relativePath)

/**
 * What the copy left in the attempt directory, read when the result is collected: tidying the
 * job afterwards removes whatever the outcome did not record.
 */
function copiedAt(jobId: string) {
  const seen: { output: string[]; logs: string[]; note: Buffer | null } = {
    output: [],
    logs: [],
    note: null,
  }
  const onStep = (step: string) => {
    if (step !== 'attempt:result-collected') return
    const attempt = attemptDir(queue.root, jobId, queue.listAttempts(jobId)[0]!.id)
    seen.output = readdirSync(join(attempt, 'output'))
    seen.logs = readdirSync(join(attempt, 'logs'))
    const note = join(attempt, 'logs', 'slot-runner.log')
    seen.note = existsSync(note) ? readFileSync(note) : null
  }
  return { seen, onStep }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(condition: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 25))
  }
}

/** The slot holds only a fresh epoch, its FIFO, and the next generation's announcement. */
function expectClean() {
  const inside = readdirSync(inDir).sort()
  expect(inside).toHaveLength(2)
  expect(inside).toContain(IN_FILES.epoch)
  const epoch = JSON.parse(readFileSync(join(inDir, IN_FILES.epoch), 'utf8')).epoch
  expect(inside).toContain(aliveFifoName(epoch))
  for (const name of readdirSync(outDir))
    expect(name === 'heartbeat.json' || name === `ready-${epoch}.json`).toBe(true)
}

/** An attempt directory exactly as the supervisor leaves it before `start`. */
async function preparedAttempt(mode: string, limits: ProcessLimits) {
  const { jobId } = await job(mode)
  const claim = queue.claimNext('test-worker', 60_000)
  if (claim.kind !== 'claimed') throw new Error(claim.kind)
  const files = queue.listFiles(jobId)
  const manifest = await verifiedManifest(queue.getJob(jobId)!, files)
  const request = buildRequest({
    job: queue.getJob(jobId)!,
    attemptId: claim.lease.attemptId,
    manifest,
    limits,
    capabilities: { selfHostedViewerDecoders: false },
    applicationGitSha: GIT_SHA,
  })
  const roots = prepareAttemptDirectory(queue.root, request)
  await stageInput(queue.root, jobId, claim.lease.attemptId, manifest, files)
  return { request, roots }
}

test('the isolation gate requires the same self-checks as the runner', () => {
  expect(REQUIRED_SELF_CHECKS).toEqual([...WORKER_SELF_CHECKS])
})

describe('a job through the slot', () => {
  test('input staged, converter run with the allowlist, result copied out, slot renewed', async () => {
    const service = startWorkerService()
    const { jobId } = await job('succeed')
    const result = ran(await worker(createSlotRunner(runnerOptions())).runOnce())
    expect(result.outcome).toMatchObject({ status: 'review_ready', route: 'blender' })
    expect(recorded(result).sort()).toEqual([
      'logs/adapter.log',
      'logs/converter-stderr.log',
      'logs/converter-stdout.log',
      'logs/seen.json',
      'output/model.glb',
      'result.json',
      'review.json',
    ])
    const attempt = queue.listAttempts(jobId)[0]!
    const copied = attemptDir(queue.root, jobId, attempt.id)
    const seen = JSON.parse(readFileSync(join(copied, 'logs', 'seen.json'), 'utf8'))
    expect(seen.env).toEqual([
      'HOME',
      'IMPORT_ATTEMPT_ROOT',
      'IMPORT_INPUT_ROOT',
      'IMPORT_REQUEST_FILE',
      'LANG',
      'PATH',
      'TMPDIR',
    ])
    expect(seen.cwd.endsWith('/slot-out/scratch')).toBe(true)
    expect(seen.input).toEqual(['model.succeed'])
    expect(seen.attemptId).toBe(attempt.id)
    expect(readFileSync(join(copied, 'logs', 'converter-stdout.log'), 'utf8')).toBe('converting\n')
    // The generation ran one job and exited; the next one has announced a fresh epoch.
    await waitFor(() => service.generations() >= 2)
    await waitFor(() => readdirSync(outDir).some((n) => n.startsWith('ready-')))
    expectClean()

    // And the next job runs on the next generation.
    await job('succeed')
    const second = ran(await worker(createSlotRunner(runnerOptions())).runOnce())
    expect(second.outcome.status).toBe('review_ready')
  })

  test('with no worker running, the preflight fails and nothing is staged', async () => {
    await job('succeed')
    const result = ran(
      await worker(createSlotRunner(runnerOptions({ readyTimeoutMs: 300 }))).runOnce(),
    )
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'isolation_unavailable' })
    expect((result.outcome as { detail: string }).detail).toContain('no worker answered')
    expect(existsSync(join(inDir, IN_FILES.request))).toBe(false)
  })

  test('by default every check is required, and a host that is not a worker container fails them', async () => {
    startWorkerService()
    await job('succeed')
    const { requiredChecks: _, ...defaults } = runnerOptions()
    const result = ran(await worker(createSlotRunner(defaults)).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'isolation_unavailable' })
    const detail = (result.outcome as { detail: string }).detail
    expect(detail).toContain('pid-1')
    expect(detail).toContain('slot-bounded')
    expect(WORKER_SELF_CHECKS.length).toBeGreaterThan(10)
    expect(existsSync(join(inDir, IN_FILES.request))).toBe(false)
  })

  test('a non-zero exit is a crash, and its logs are kept', async () => {
    startWorkerService()
    await job('exit-3')
    const result = ran(await worker(createSlotRunner(runnerOptions())).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'converter_crashed' })
    expect((result.outcome as { detail: string }).detail).toContain('exit code 3')
    expect(recorded(result)).toContain('logs/converter-stderr.log')
  })

  test('a format this image has no converter for ends with exit 127 and the reason in worker.log', async () => {
    startWorkerService()
    const { jobId } = await insertQueuedJob(queue, {
      files: [{ path: 'drawing.dwg', role: 'source', content: 'not converted here' }],
    })
    const result = ran(await worker(createSlotRunner(runnerOptions())).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'converter_crashed' })
    expect((result.outcome as { detail: string }).detail).toContain('exit code 127')
    const attempt = queue.listAttempts(jobId)[0]!
    const log = readFileSync(
      join(attemptDir(queue.root, jobId, attempt.id), 'logs', 'worker.log'),
      'utf8',
    )
    expect(log).toContain('no converter for route auto (.dwg)')
  })

  test('PID 1 writes the status last: a status forged by the converter is overwritten', async () => {
    startWorkerService()
    await job('forge-status')
    const result = ran(await worker(createSlotRunner(runnerOptions())).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'converter_crashed' })
    expect((result.outcome as { detail: string }).detail).toContain('exit code 5')
  })

  test('what the converter left running in its group is stopped when it exits', async () => {
    startWorkerService()
    const { jobId } = await job('group-child')
    const result = ran(await worker(createSlotRunner(runnerOptions())).runOnce())
    expect(result.outcome.status).toBe('review_ready')
    const attempt = queue.listAttempts(jobId)[0]!
    const pid = Number(
      readFileSync(join(attemptDir(queue.root, jobId, attempt.id), 'logs', 'child.txt'), 'utf8'),
    )
    await waitFor(() => !alive(pid))
  })
})

describe('wall time and cancellation, with no Docker socket', () => {
  test('the supervisor’s wall time cancels through the slot, and the slot is usable again', async () => {
    startWorkerService()
    await job('sleep')
    const result = ran(
      await worker(createSlotRunner(runnerOptions()), {
        limits: { ...PROCESS_LIMIT_MAXIMA, wallTimeMs: 1000 },
      }).runOnce(),
    )
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'timeout' })
    expect(result.outcome.processEnded).toBeUndefined()
    await job('succeed')
    const next = ran(await worker(createSlotRunner(runnerOptions())).runOnce())
    expect(next.outcome.status).toBe('review_ready')
  })

  test('the worker stops the converter at its own deadline when the application does nothing', async () => {
    startWorkerService()
    const limits = { ...PROCESS_LIMIT_MAXIMA, wallTimeMs: 1000 }
    const { request, roots } = await preparedAttempt('sleep', limits)
    const runner = createSlotRunner(runnerOptions({ killGraceMs: 200 }))
    expect((await runner.preflight(roots, limits)).ok).toBe(true)
    const started = Date.now()
    // Nobody calls kill: the worker's own deadline (wall time, grace and margin) ends the job.
    const running = await runner.start(request, roots, limits)
    const exit = await running.exited
    const elapsed = Date.now() - started
    expect(exit).toEqual({ code: null, signal: 'worker-deadline' })
    expect(elapsed).toBeGreaterThanOrEqual(1000)
    expect(elapsed).toBeLessThan(15_000)
    const pid = Number(readFileSync(join(roots.attemptRoot, 'logs', 'pid.txt'), 'utf8'))
    expect(alive(pid)).toBe(false)
    expect(readFileSync(join(roots.attemptRoot, 'logs', 'worker.log'), 'utf8')).toContain(
      'wall time',
    )
  })

  test('a FIFO planted where the worker logs does not stall it', async () => {
    startWorkerService()
    await job('fifo-log')
    const result = ran(
      await worker(createSlotRunner(runnerOptions()), {
        limits: { ...PROCESS_LIMIT_MAXIMA, wallTimeMs: 1000 },
      }).runOnce(),
    )
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'timeout' })
    expect(result.outcome.processEnded).toBeUndefined()
  })

  test('cancel: SIGTERM, the grace, then SIGKILL for a converter that ignores SIGTERM', async () => {
    startWorkerService()
    const { jobId } = await job('ignore-term')
    const run = worker(createSlotRunner(runnerOptions())).runOnce()
    await waitFor(() => existsSync(join(outDir, 'logs', 'pid.txt')))
    const pid = Number(readFileSync(join(outDir, 'logs', 'pid.txt'), 'utf8'))
    expect(queue.cancel(jobId)).toEqual({ ok: true, from: 'running' })
    const result = ran(await run)
    expect(result).toMatchObject({ completed: false, refusal: 'cancelled' })
    expect(alive(pid)).toBe(false)
    expect(queue.listAttempts(jobId)[0]!.state).toBe('cancelled')
  })

  test('an application that dies mid-attempt: the next one cancels, waits and renews the slot', async () => {
    startWorkerService()
    const limits = { ...PROCESS_LIMIT_MAXIMA, wallTimeMs: 60_000 }
    const { request, roots } = await preparedAttempt('sleep', limits)
    const child = spawn(
      process.execPath,
      [
        START_AND_DIE,
        JSON.stringify({ inDir, outDir, attemptRoot: roots.attemptRoot, request, limits }),
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    await new Promise<void>((resolve) =>
      child.stdout!.on('data', (d) => String(d).includes('started') && resolve()),
    )
    await waitFor(() => existsSync(join(outDir, 'logs', 'pid.txt')))
    const pid = Number(readFileSync(join(outDir, 'logs', 'pid.txt'), 'utf8'))
    child.kill('SIGKILL')
    // A fresh application process finds the go, cancels it and gets a clean slot back.
    const runner = createSlotRunner(runnerOptions())
    const report = await runner.preflight(roots, limits)
    expect(report.ok).toBe(true)
    expect(alive(pid)).toBe(false)
    expectClean()
  })

  test('a go left for an earlier worker is never run by a new one', async () => {
    // As after a crash: an epoch, its FIFO and a go for a generation that no longer exists.
    writeFileSync(
      join(inDir, IN_FILES.epoch),
      JSON.stringify({ protocol: 1, epoch: 'a'.repeat(32) }),
    )
    spawn('mkfifo', [join(inDir, aliveFifoName('a'.repeat(32)))]).once('exit', () => {})
    await waitFor(() => existsSync(join(inDir, aliveFifoName('a'.repeat(32)))))
    const go = { protocol: 1, epoch: 'a'.repeat(32), bootId: 'b'.repeat(32), attemptId: 'x' }
    writeFileSync(
      join(inDir, IN_FILES.go),
      JSON.stringify({
        ...go,
        startBy: Date.now() + 60_000,
        deadline: Date.now() + 60_000,
        killGraceMs: 0,
      }),
    )
    startWorkerService()
    await new Promise((r) => setTimeout(r, 500))
    expect(readdirSync(outDir)).toEqual([])
    // The application's next preflight sees nothing holds that epoch, wipes and renews.
    const runner = createSlotRunner(runnerOptions())
    const limits = { ...PROCESS_LIMIT_MAXIMA }
    expect(
      (await runner.preflight({ inputRoot: '', attemptRoot: '' } as AttemptRoots, limits)).ok,
    ).toBe(true)
    expectClean()
  })
})

test('a cancel left behind without a go (a staging that failed) does not start a restart loop', async () => {
  const epoch = 'c'.repeat(32)
  writeFileSync(join(inDir, IN_FILES.epoch), JSON.stringify({ protocol: 1, epoch }))
  spawn('mkfifo', [join(inDir, aliveFifoName(epoch))])
  await waitFor(() => existsSync(join(inDir, aliveFifoName(epoch))))
  writeFileSync(
    join(inDir, IN_FILES.cancel),
    JSON.stringify({ protocol: 1, epoch, attemptId: 'x', graceMs: 0 }),
  )
  const service = startWorkerService()
  await new Promise((r) => setTimeout(r, 500))
  // The generation stays silent instead of announcing, seeing the cancel and exiting.
  expect(service.generations()).toBe(1)
  expect(readdirSync(outDir)).toEqual([])
  const runner = createSlotRunner(runnerOptions())
  const roots = { inputRoot: '', attemptRoot: '' } as AttemptRoots
  expect((await runner.preflight(roots, { ...PROCESS_LIMIT_MAXIMA })).ok).toBe(true)
  expect(service.generations()).toBe(1)
  expectClean()
})

describe('copying out stays within the attempt limits', () => {
  test('too many log entries are refused and the slot can run the next job', async () => {
    startWorkerService()
    const { jobId } = await job('many-log-entries')
    const { seen, onStep } = copiedAt(jobId)
    const result = ran(await worker(createSlotRunner(runnerOptions()), { onStep }).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'resource_limit_exceeded' })
    expect(seen.note!.toString('utf8')).toContain('more than 5000 entries')
    await waitFor(() => readdirSync(outDir).some((name) => name.startsWith('ready-')))
    expectClean()
    await job('succeed')
    expect(ran(await worker(createSlotRunner(runnerOptions())).runOnce()).outcome.status).toBe(
      'review_ready',
    )
  })

  test('logs past logBytes: resource_limit_exceeded, and no more than one byte over is copied', async () => {
    startWorkerService()
    const { jobId } = await job('big-logs')
    const { seen, onStep } = copiedAt(jobId)
    const result = ran(await worker(createSlotRunner(runnerOptions()), { onStep }).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'resource_limit_exceeded' })
    expect(seen.logs).toEqual(['slot-runner.log'])
    expect(seen.note!.length).toBe(PROCESS_LIMIT_MAXIMA.logBytes + 1)
    expect(seen.note!.toString('utf8')).toContain('over the 1048576-byte limit')
  })

  test('a result.json over 4 MiB is refused for its size', async () => {
    startWorkerService()
    await job('big-result')
    const result = ran(await worker(createSlotRunner(runnerOptions())).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'converter_output_invalid' })
    expect((result.outcome as { detail: string }).detail).toContain('at most 4194304 bytes')
  })

  test('outputs past outputBytes are not copied, and the note says why', async () => {
    startWorkerService()
    const { jobId } = await job('big-output')
    const { seen, onStep } = copiedAt(jobId)
    const result = ran(
      await worker(createSlotRunner(runnerOptions()), {
        limits: { ...PROCESS_LIMIT_MAXIMA, outputBytes: 1024 * 1024 },
        onStep,
      }).runOnce(),
    )
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'converter_output_invalid' })
    expect(seen.output).toEqual([])
    expect(seen.note!.toString('utf8')).toContain('over the 1048576-byte limit')
    expect(recorded(result)).toContain('logs/slot-runner.log')
  })

  test('a link in output/ is never followed or copied', async () => {
    startWorkerService()
    const { jobId } = await job('link-output')
    const { seen, onStep } = copiedAt(jobId)
    const result = ran(await worker(createSlotRunner(runnerOptions()), { onStep }).runOnce())
    expect(result.outcome).toMatchObject({ status: 'failed', code: 'converter_output_invalid' })
    expect(seen.output).toEqual([])
  })

  test('a slot the converter tried to jam (a tree deeper than a path, mode 0000, a FIFO) is wiped', async () => {
    startWorkerService()
    await job('jam')
    const first = ran(await worker(createSlotRunner(runnerOptions())).runOnce())
    expect(first.outcome).toMatchObject({ status: 'review_ready' })
    await waitFor(() => readdirSync(outDir).some((n) => n.startsWith('ready-')))
    expectClean()
    await job('succeed')
    const next = ran(await worker(createSlotRunner(runnerOptions())).runOnce())
    expect(next.outcome.status).toBe('review_ready')
  })
})

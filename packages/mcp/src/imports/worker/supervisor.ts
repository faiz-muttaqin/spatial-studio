import { opendirSync } from 'node:fs'
import {
  type ConversionRequest,
  ConversionResultSchema,
  type DeploymentCapabilities,
  type FailureCode,
  IsolationReportSchema,
  manifestPathProblem,
  type OutputFile,
  PROCESS_LIMIT_MAXIMA,
  type ProcessLimits,
  ProcessLimitsSchema,
} from '@pascal-app/core/import-contract'
import { boundDetail } from '../queue/housekeeping'
import { lstatOrNull, managedFileStats } from '../queue/safe-fs'
import {
  type AttemptOutcome,
  type ImportQueue,
  type ImportStep,
  isRecordablePath,
  type Lease,
  type RecordedFile,
} from '../queue/store'
import type { PreviewRenderer } from '../review/preview'
import { type ReviewOptions, reviewOutputs } from '../review/record'
import {
  AttemptFailure,
  buildRequest,
  hashFile,
  prepareAttemptDirectory,
  readBounded,
  stageInput,
  verifiedManifest,
} from './attempt'
import type { AttemptRoots, ConversionExit, ConverterRunner } from './runner'

export interface SupervisorOptions {
  /** Provenance for the request (the deployment's `PASCAL_RUNTIME_VERSION`, a full Git SHA). */
  applicationGitSha: string
  /** At most the contract maxima (§6); callers may only lower them. */
  limits?: ProcessLimits
  capabilities?: DeploymentCapabilities
  /** Grace between SIGTERM and SIGKILL when a converter is stopped. */
  killGraceMs?: number
  /** A preflight that has not answered by then counts as failed. Default 60 s. */
  preflightTimeoutMs?: number
  /** Draws a preview of each admitted model; without one, every preview is recorded missing. */
  preview?: PreviewRenderer
  /** Each preview not drawn by then is recorded missing. Default 60 s. */
  previewTimeoutMs?: number
  onStep?: (step: ImportStep) => void
}

/** `result.json` larger than this is not read. */
export const MAX_RESULT_BYTES = 4 * 1024 * 1024

const OUTPUT_ROLE: Record<OutputFile['role'], RecordedFile['role']> = {
  master: 'output',
  'delivery-desktop': 'output',
  'delivery-mobile': 'output',
  collider: 'output',
  preview: 'preview',
  report: 'report',
}

export const resolveLimits = (limits: ProcessLimits = PROCESS_LIMIT_MAXIMA) =>
  ProcessLimitsSchema.parse(limits)

const failed = (code: FailureCode, detail: string, files: RecordedFile[] = []): AttemptOutcome => ({
  status: 'failed',
  code,
  detail: boundDetail(detail),
  files,
})

/**
 * Runs one leased attempt to an outcome; the caller records it with `ImportQueue.complete`.
 *
 * Order: verify the manifest against the recorded hash, build the request, create the attempt
 * directory and `request.json`, mark the attempt running, run the runner's isolation preflight,
 * and only if it passes stage the input, start the converter, and collect its result under the
 * wall time. `signal` (a cancel, a lost lease, a shutdown) stops the converter's process tree.
 * Every expected failure is an outcome with a contract failure code, never a throw.
 */
export async function superviseAttempt(
  queue: ImportQueue,
  lease: Lease,
  runner: ConverterRunner,
  signal: AbortSignal,
  options: SupervisorOptions,
): Promise<AttemptOutcome> {
  const limits = resolveLimits(options.limits)
  try {
    const job = queue.getJob(lease.jobId)
    if (!job) return failed('internal_error', 'the job row is gone')
    const files = queue.listFiles(lease.jobId)
    const manifest = await verifiedManifest(job, files)
    const request = buildRequest({
      job,
      attemptId: lease.attemptId,
      manifest,
      limits,
      capabilities: options.capabilities ?? { selfHostedViewerDecoders: false },
      applicationGitSha: options.applicationGitSha,
    })
    const roots = prepareAttemptDirectory(queue.root, request, options.onStep)
    if (!queue.markRunning(lease))
      return failed('cancelled', 'the lease was lost before the converter started')
    options.onStep?.('attempt:running')

    const preflight = await withinTime(
      runner.preflight(roots, limits),
      options.preflightTimeoutMs ?? 60_000,
      signal,
    )
    if (preflight === 'cancelled') return failed('cancelled', 'cancelled during the preflight')
    if (preflight === 'timeout')
      return failed('isolation_unavailable', 'the preflight did not answer in time')
    const isolation = IsolationReportSchema.safeParse(
      'error' in preflight ? undefined : preflight.value,
    )
    if (!isolation.success)
      return failed(
        'isolation_unavailable',
        `the preflight did not report: ${'error' in preflight ? preflight.error : 'malformed report'}`,
      )
    if (!isolation.data.ok)
      return failed(
        'isolation_unavailable',
        isolation.data.checks
          .filter((c) => !c.passed)
          .map((c) => `${c.name}: ${c.detail}`)
          .join('; ') || 'preflight reported no checks',
      )
    if (signal.aborted) return failed('cancelled', 'cancelled before the input was staged')

    await stageInput(queue.root, lease.jobId, lease.attemptId, manifest, files)
    if (signal.aborted) return failed('cancelled', 'cancelled before the converter started')
    // The preflight and the staging can outlast a lease; nothing starts on a lease that is gone.
    if (!queue.leaseIsLive(lease))
      return failed('cancelled', 'the lease was lost before the converter started')
    const run = await runUnderWallTime(
      runner,
      request,
      roots,
      limits,
      signal,
      options.killGraceMs ?? 5000,
    )
    const unconfirmed = run.stopped
      ? ''
      : `; the process tree could not be confirmed stopped: ${run.stopError}`
    let outcome: AttemptOutcome
    if (run.kind === 'timeout')
      outcome = failed('timeout', `wall time of ${limits.wallTimeMs} ms elapsed${unconfirmed}`)
    else if (run.kind === 'cancelled')
      outcome = failed('cancelled', `the attempt was stopped${unconfirmed}`)
    else if (!run.stopped)
      outcome = failed('converter_crashed', `the converter left processes behind${unconfirmed}`)
    else
      outcome = await collectResult(queue.root, request, roots, run.exit, limits, {
        preview: options.preview,
        previewTimeoutMs: options.previewTimeoutMs,
        signal,
      })
    options.onStep?.('attempt:result-collected')
    return run.stopped ? outcome : { ...outcome, processEnded: false }
  } catch (error) {
    if (error instanceof AttemptFailure) return failed(error.code, error.message)
    return failed('internal_error', (error as Error)?.message ?? String(error))
  }
}

type Settled<T> = { value: T } | { error: string }

/** Settles `work`, or answers 'timeout' after `ms`, or 'cancelled' when `signal` aborts. */
async function withinTime<T>(
  work: Promise<T>,
  ms: number,
  signal: AbortSignal,
): Promise<Settled<T> | 'timeout' | 'cancelled'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stop = new Promise<'timeout' | 'cancelled'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
    onAbort = () => resolve('cancelled')
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([
      work.then(
        (value) => ({ value }),
        (error: unknown) => ({ error: (error as Error)?.message ?? String(error) }),
      ),
      stop,
    ])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

type RunEnd = (
  | { kind: 'exited'; exit: ConversionExit }
  | { kind: 'timeout' }
  | { kind: 'cancelled' }
) & { stopped: boolean; stopError?: string }

/**
 * Starts the converter and waits for it to exit, for the wall time to pass or for `signal`. In
 * every case the whole process tree is then stopped, including after a normal exit, because a
 * descendant can outlive the converter's own process; only a confirmed stop lets the attempt be
 * recorded as ended.
 */
async function runUnderWallTime(
  runner: ConverterRunner,
  request: ConversionRequest,
  roots: AttemptRoots,
  limits: ProcessLimits,
  signal: AbortSignal,
  killGraceMs: number,
): Promise<RunEnd> {
  const running = await runner.start(request, roots, limits)
  const first = await withinTime(running.exited, limits.wallTimeMs, signal)
  let stopped = true
  let stopError: string | undefined
  try {
    await running.kill(first === 'timeout' || first === 'cancelled' ? killGraceMs : 0)
  } catch (error) {
    stopped = false
    stopError = (error as Error)?.message ?? String(error)
  }
  if (first === 'timeout' || first === 'cancelled') return { kind: first, stopped, stopError }
  if ('error' in first)
    return { kind: 'exited', exit: { code: null, signal: 'unknown' }, stopped, stopError }
  return { kind: 'exited', exit: first.value, stopped, stopError }
}

/**
 * Reads `result.json` and checks every claim in it against the disk. A zero exit code is never
 * success on its own (§8), and a non-zero exit is a crash whatever the result says. A result with
 * outputs is then reviewed (`reviewOutputs`): its models admitted, drawn and recorded in
 * `review.json`, before the job can reach `review_ready`.
 */
export async function collectResult(
  root: string,
  request: ConversionRequest,
  roots: AttemptRoots,
  exit: ConversionExit,
  limits: ProcessLimits,
  review: ReviewOptions = {},
): Promise<AttemptOutcome> {
  const logs = await collectLogs(root, `${roots.attemptRoot}/logs`, limits.logBytes)
  if (!Array.isArray(logs)) return failed('resource_limit_exceeded', logs.over)

  // A non-zero exit or a signal is a crash whatever result.json says, or whether it parses.
  if (exit.code !== 0 || exit.signal)
    return failed(
      'converter_crashed',
      `the converter stopped with ${exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`}`,
      logs,
    )
  const resultPath = `${roots.attemptRoot}/result.json`
  if (!lstatOrNull(resultPath))
    return failed(
      'converter_output_invalid',
      'the converter exited 0 without writing result.json',
      logs,
    )
  const resultFile = await readBounded(root, resultPath, MAX_RESULT_BYTES)
  if (!resultFile)
    return failed(
      'converter_output_invalid',
      `result.json is not a regular file of at most ${MAX_RESULT_BYTES} bytes`,
      logs,
    )
  const report: RecordedFile = {
    role: 'report',
    relativePath: 'result.json',
    bytes: resultFile.data.length,
    sha256: resultFile.sha256,
  }
  let parsed
  try {
    parsed = ConversionResultSchema.safeParse(JSON.parse(resultFile.data.toString('utf8')))
  } catch {
    return failed('converter_output_invalid', 'result.json is not JSON', logs)
  }
  if (!parsed.success)
    return failed(
      'converter_output_invalid',
      `result.json does not match the contract: ${parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
      logs,
    )
  const result = parsed.data
  const echo = result.report
  if (
    echo.jobId !== request.jobId ||
    echo.attemptId !== request.attemptId ||
    echo.sourceManifestSha256 !== request.manifest.manifestSha256
  )
    return failed(
      'converter_output_invalid',
      'result.json describes another job, attempt or manifest',
      logs,
    )

  const kept = [report, ...logs]
  if (result.status === 'failed' || result.status === 'cancelled')
    return {
      ...failed(result.failure!.code, result.failure!.detail, kept),
      route: echo.converter.route,
      reportSha256: report.sha256,
    }

  const outputs: RecordedFile[] = []
  let outputBytes = 0
  if (new Set(result.outputs.map((o) => o.path)).size !== result.outputs.length)
    return failed('converter_output_invalid', 'result.json lists an output path twice', kept)
  for (const output of result.outputs) {
    const problem =
      manifestPathProblem(output.path) ??
      (isRecordablePath(`output/${output.path}`) ? null : 'not a path the queue can record')
    if (problem)
      return failed('converter_output_invalid', `output ${output.path}: ${problem}`, kept)
    const path = `${roots.attemptRoot}/output/${output.path}`
    const stats = managedFileStats(root, path)
    if (!stats || stats.size !== output.bytes)
      return failed(
        'converter_output_invalid',
        `output ${output.path} is missing, not a regular file or the wrong size`,
        kept,
      )
    if (outputBytes + stats.size > limits.outputBytes)
      return failed('resource_limit_exceeded', `outputs exceed ${limits.outputBytes} bytes`, kept)
    const actual = await hashFile(path)
    if (
      actual.bytes !== output.bytes ||
      actual.sha256 !== output.sha256 ||
      echo.outputSha256[output.path] !== actual.sha256
    )
      return failed(
        'converter_output_invalid',
        `output ${output.path} does not match result.json`,
        kept,
      )
    outputBytes += actual.bytes
    outputs.push({
      role: OUTPUT_ROLE[output.role],
      relativePath: `output/${output.path}`,
      bytes: actual.bytes,
      sha256: actual.sha256,
    })
  }
  if (!outputs.length)
    return failed('converter_output_invalid', 'no output file was produced', kept)
  const reviewed = await reviewOutputs(root, roots.attemptRoot, result.outputs, review)
  if (!reviewed.ok)
    return {
      ...failed(reviewed.code, reviewed.detail, kept),
      route: echo.converter.route,
      reportSha256: report.sha256,
    }
  return {
    status: 'review_ready',
    route: echo.converter.route,
    reportSha256: report.sha256,
    files: [...outputs, ...reviewed.files, ...kept],
  }
}

/** Bounds on the walk of `logs/`: depth, entries looked at, and files recorded. */
export const LOG_WALK_LIMITS = { maxDepth: 8, maxEntries: 5000, maxFiles: 1000 } as const

/**
 * Regular files under `logs/`, walked iteratively within `LOG_WALK_LIMITS`, never through a link
 * (links, other kinds and names the queue cannot record are left for housekeeping), sized first
 * and hashed only when the total is within `maxBytes`. Going past any bound fails the attempt
 * with `resource_limit_exceeded`.
 */
async function collectLogs(
  root: string,
  dir: string,
  maxBytes: number,
): Promise<RecordedFile[] | { over: string }> {
  const found: { path: string; relativePath: string }[] = []
  const stack: { path: string; relative: string; depth: number }[] = [
    { path: dir, relative: 'logs', depth: 0 },
  ]
  let total = 0
  let seen = 0
  while (stack.length) {
    const { path: at, relative, depth } = stack.pop()!
    let directory: ReturnType<typeof opendirSync>
    try {
      directory = opendirSync(at, { bufferSize: 64 })
    } catch {
      continue
    }
    try {
      while (true) {
        const entry = directory.readSync()
        if (!entry) break
        const name = entry.name
        seen += 1
        if (seen > LOG_WALK_LIMITS.maxEntries)
          return { over: `logs hold more than ${LOG_WALK_LIMITS.maxEntries} entries` }
        const path = `${at}/${name}`
        const stats = lstatOrNull(path)
        if (!stats || stats.isSymbolicLink()) continue
        if (stats.isDirectory()) {
          if (depth + 1 > LOG_WALK_LIMITS.maxDepth)
            return { over: `logs nest deeper than ${LOG_WALK_LIMITS.maxDepth} levels` }
          stack.push({ path, relative: `${relative}/${name}`, depth: depth + 1 })
        } else if (
          stats.isFile() &&
          isRecordablePath(`${relative}/${name}`) &&
          managedFileStats(root, path)
        ) {
          total += stats.size
          found.push({ path, relativePath: `${relative}/${name}` })
          if (total > maxBytes) return { over: `logs exceed ${maxBytes} bytes` }
          if (found.length > LOG_WALK_LIMITS.maxFiles)
            return { over: `logs hold more than ${LOG_WALK_LIMITS.maxFiles} files` }
        }
      }
    } catch {
      return { over: 'could not read the logs directory' }
    } finally {
      directory.closeSync()
    }
  }
  const files: RecordedFile[] = []
  for (const { path, relativePath } of found.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : 1,
  )) {
    const { bytes, sha256 } = await hashFile(path)
    files.push({ role: 'log', relativePath, bytes, sha256 })
  }
  return files
}

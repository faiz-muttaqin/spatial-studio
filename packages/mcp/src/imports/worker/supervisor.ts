import { readdirSync, readFileSync } from 'node:fs'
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
import type { AttemptOutcome, ImportQueue, ImportStep, Lease, RecordedFile } from '../queue/store'
import {
  AttemptFailure,
  buildRequest,
  hashFile,
  prepareAttemptDirectory,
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

    let isolation
    try {
      isolation = IsolationReportSchema.parse(await runner.preflight(roots, limits))
    } catch (error) {
      return failed(
        'isolation_unavailable',
        `preflight did not report: ${(error as Error).message}`,
      )
    }
    if (!isolation.ok)
      return failed(
        'isolation_unavailable',
        isolation.checks
          .filter((c) => !c.passed)
          .map((c) => `${c.name}: ${c.detail}`)
          .join('; ') || 'preflight reported no checks',
      )
    if (signal.aborted) return failed('cancelled', 'cancelled before the converter started')

    await stageInput(queue.root, lease.jobId, manifest, files, roots.inputRoot)
    const exit = await runUnderWallTime(
      runner,
      request,
      roots,
      limits,
      signal,
      options.killGraceMs ?? 5000,
    )
    if (exit === 'timeout') return failed('timeout', `wall time of ${limits.wallTimeMs} ms elapsed`)
    if (exit === 'cancelled') return failed('cancelled', 'the attempt was stopped')
    const outcome = await collectResult(queue.root, request, roots, exit, limits)
    options.onStep?.('attempt:result-collected')
    return outcome
  } catch (error) {
    if (error instanceof AttemptFailure) return failed(error.code, error.message)
    return failed('internal_error', (error as Error)?.message ?? String(error))
  }
}

async function runUnderWallTime(
  runner: ConverterRunner,
  request: ConversionRequest,
  roots: AttemptRoots,
  limits: ProcessLimits,
  signal: AbortSignal,
  killGraceMs: number,
): Promise<ConversionExit | 'timeout' | 'cancelled'> {
  const running = await runner.start(request, roots, limits)
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stop = new Promise<'timeout' | 'cancelled'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), limits.wallTimeMs)
    onAbort = () => resolve('cancelled')
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const first = await Promise.race([running.exited, stop])
    if (first === 'timeout' || first === 'cancelled') {
      await running.kill(killGraceMs)
      return first
    }
    return first
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Reads `result.json` and checks every claim in it against the disk. A zero exit code is never
 * success on its own (§8), and a non-zero exit is a crash whatever the result says.
 */
export async function collectResult(
  root: string,
  request: ConversionRequest,
  roots: AttemptRoots,
  exit: ConversionExit,
  limits: ProcessLimits,
): Promise<AttemptOutcome> {
  const logs = await collectLogs(root, `${roots.attemptRoot}/logs`, limits.logBytes)
  if (!Array.isArray(logs)) return failed('resource_limit_exceeded', logs.over)

  const exitText = exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`
  const resultPath = `${roots.attemptRoot}/result.json`
  const stats = managedFileStats(root, resultPath)
  if (!stats)
    return exit.code === 0 && !exit.signal
      ? failed(
          'converter_output_invalid',
          'the converter exited 0 without writing result.json',
          logs,
        )
      : failed('converter_crashed', `the converter stopped with ${exitText} and no result`, logs)
  if (stats.size > MAX_RESULT_BYTES)
    return failed('converter_output_invalid', `result.json is over ${MAX_RESULT_BYTES} bytes`, logs)

  const resultFile = await hashFile(resultPath)
  const report: RecordedFile = {
    role: 'report',
    relativePath: 'result.json',
    bytes: resultFile.bytes,
    sha256: resultFile.sha256,
  }
  let parsed
  try {
    parsed = ConversionResultSchema.safeParse(JSON.parse(readFileSync(resultPath, 'utf8')))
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
  if (exit.code !== 0 || exit.signal)
    return failed(
      'converter_crashed',
      `the converter stopped with ${exitText}${result.failure ? `: ${result.failure.detail}` : ''}`,
      kept,
    )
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
    const problem = manifestPathProblem(output.path)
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
  return {
    status: 'review_ready',
    route: echo.converter.route,
    reportSha256: report.sha256,
    files: [...outputs, ...kept],
  }
}

/**
 * Regular files under `logs/` (links and anything else are ignored), sized first and hashed only
 * when the total is within `maxBytes` and there are at most 1,000 of them.
 */
async function collectLogs(
  root: string,
  dir: string,
  maxBytes: number,
): Promise<RecordedFile[] | { over: string }> {
  const found: { path: string; relativePath: string }[] = []
  let total = 0
  const walk = (at: string, relative: string): string | null => {
    let names: string[]
    try {
      names = readdirSync(at).sort()
    } catch {
      return null
    }
    for (const name of names) {
      const path = `${at}/${name}`
      const stats = lstatOrNull(path)
      if (!stats || stats.isSymbolicLink()) continue
      if (stats.isDirectory()) {
        const over = walk(path, `${relative}/${name}`)
        if (over) return over
      } else if (stats.isFile() && managedFileStats(root, path)) {
        total += stats.size
        found.push({ path, relativePath: `${relative}/${name}` })
        if (total > maxBytes) return `logs exceed ${maxBytes} bytes`
        if (found.length > 1000) return 'logs hold more than 1,000 files'
      }
    }
    return null
  }
  const over = walk(dir, 'logs')
  if (over) return { over }
  const files: RecordedFile[] = []
  for (const { path, relativePath } of found) {
    const { bytes, sha256 } = await hashFile(path)
    files.push({ role: 'log', relativePath, bytes, sha256 })
  }
  return files
}

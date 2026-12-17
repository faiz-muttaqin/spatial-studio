/**
 * The application's side of `../../slot-image.test.ts`, run inside a container that stands in for
 * the editor: it mounts the slot's two volumes read-write, opens a queue and runs one attempt
 * through the real slot runner, which requires every check by default. Prints one JSON line.
 *
 *   bun image-driver.ts <inDir> <outDir> ready
 *   bun image-driver.ts <inDir> <outDir> run <extension> [wallTimeMs]
 *   bun image-driver.ts <inDir> <outDir> cancel <extension>
 *   bun image-driver.ts <inDir> <outDir> start-and-exit <extension> <wallTimeMs>
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROCESS_LIMIT_MAXIMA } from '@pascal-app/core/import-contract'
import { attemptDir } from '../../../contract'
import { GIT_SHA, insertQueuedJob, openQueue } from '../../../queue/test-support/fixtures'
import { buildRequest, prepareAttemptDirectory, stageInput, verifiedManifest } from '../../attempt'
import { ImportWorker } from '../../loop'
import { createSlotRunner } from '../../slot-runner'

const [inDir, outDir, scenario, extension, wallTime] = process.argv.slice(2) as [
  string,
  string,
  string,
  string | undefined,
  string | undefined,
]
const MiB = 1024 * 1024
// The test's out volume is sized for these: 64 + 16 + 1 MiB.
const limits = {
  ...PROCESS_LIMIT_MAXIMA,
  scratchBytes: 64 * MiB,
  outputBytes: 16 * MiB,
  wallTimeMs: Number(wallTime ?? 60_000),
}
mkdirSync('/work/db', { recursive: true })
const queue = await openQueue('/work/db/scenes.db')
const runner = createSlotRunner({
  slot: { name: 'a', inDir, outDir },
  readyTimeoutMs: 30_000,
  pollMs: 50,
})
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)

if (scenario === 'ready') {
  print(await runner.preflight({ inputRoot: '/nonexistent', attemptRoot: '/nonexistent' }, limits))
} else if (scenario === 'start-and-exit') {
  // An application that hands the job over and dies: only the worker's own deadline is left.
  const { jobId } = await insertQueuedJob(queue, {
    files: [{ path: `model.${extension}`, role: 'source', content: 'source bytes' }],
  })
  const claim = queue.claimNext('image-driver', 60_000)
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
  const report = await runner.preflight(roots, limits)
  if (!report.ok) throw new Error(JSON.stringify(report))
  await runner.start(request, roots, limits)
  print({ handedOverAt: Date.now() })
  process.exit(0)
} else {
  const { jobId } = await insertQueuedJob(queue, {
    files: [{ path: `model.${extension}`, role: 'source', content: 'source bytes' }],
  })
  let detail: Record<string, unknown> = {}
  const onStep = (step: string) => {
    if (step !== 'attempt:result-collected') return
    const attempt = queue.listAttempts(jobId)[0]!
    const logs = join(attemptDir(queue.root, jobId, attempt.id), 'logs')
    for (const name of ['seen.json', 'worker.log'])
      if (existsSync(join(logs, name))) detail[name] = readFileSync(join(logs, name), 'utf8')
  }
  const worker = new ImportWorker({
    queue,
    runner,
    applicationGitSha: GIT_SHA,
    leaseMs: 60_000,
    limits,
    killGraceMs: 500,
    preflightTimeoutMs: 60_000,
    onStep,
  })
  const started = Date.now()
  const run = worker.runOnce()
  if (scenario === 'cancel') {
    const pidFile = join(outDir, 'logs', 'pid.txt')
    while (!existsSync(pidFile)) await new Promise((r) => setTimeout(r, 50))
    detail = { ...detail, cancelAfterMs: Date.now() - started, cancel: queue.cancel(jobId) }
  }
  const result = await run
  if (result.kind !== 'ran') throw new Error(result.kind)
  const { files, ...outcome } = result.outcome
  print({
    elapsedMs: Date.now() - started,
    outcome: { ...outcome, files: files.map((f) => f.relativePath) },
    refusal: result.refusal,
    attempt: queue.listAttempts(jobId)[0]!.state,
    ...detail,
  })
}
queue.close()

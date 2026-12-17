/**
 * Test-only, for checking review and publication in a locally running editor: takes one synthetic
 * job to `review_ready` in a scratch data folder with the canned runner (no converter runs), the
 * path the review tests use. Never shipped: `test-support/` is outside the build and the package,
 * and no runtime entry point imports it. It refuses to run without an explicit `PASCAL_DATA_DIR`.
 * Run it while the editor is stopped, so that the editor's own worker does not take the job first.
 *
 *   PASCAL_DATA_DIR=<scratch folder> bun packages/mcp/src/imports/review/test-support/seed-review-ready.ts
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ConversionResult } from '@pascal-app/core/import-contract'
import { resolveDefaultDatabasePath } from '../../../storage/sqlite-scene-store'
import { ImportQueue } from '../../queue/store'
import { GIT_SHA, insertQueuedJob } from '../../queue/test-support/fixtures'
import { cannedRunner } from '../../queue/test-support/runners'
import { ImportWorker } from '../../worker/loop'
import type { ConverterRunner } from '../../worker/runner'

const dataDir = process.env.PASCAL_DATA_DIR
if (!dataDir || process.env.PASCAL_DB_PATH) {
  console.error('Set PASCAL_DATA_DIR to a scratch folder (and not PASCAL_DB_PATH).')
  process.exit(2)
}

const canned = cannedRunner('succeed')
/** The canned result, its report saying plainly that it was seeded. */
const runner: ConverterRunner = {
  ...canned,
  async start(request, roots) {
    const running = await canned.start(request, roots)
    const path = join(roots.attemptRoot, 'result.json')
    const result = JSON.parse(readFileSync(path, 'utf8')) as ConversionResult
    result.report.coverage = [{ kind: 'mesh', count: 1, accounting: 'in-output' }]
    result.report.warnings = [
      {
        code: 'seeded_for_local_check',
        severity: 'info',
        message: 'This job was seeded by a test script; no converter ran.',
      },
    ]
    writeFileSync(path, JSON.stringify(result))
    return running
  },
}

const queue = await ImportQueue.open({ databasePath: resolveDefaultDatabasePath(process.env) })
try {
  const { jobId } = await insertQueuedJob(queue, {
    files: [{ path: 'Synthetic cube.obj', content: 'synthetic source, not a real model\n' }],
  })
  await new ImportWorker({ queue, runner, applicationGitSha: GIT_SHA }).runOnce()
  const state = queue.getJob(jobId)?.state
  console.log(`${jobId} ${state}`)
  if (state !== 'review_ready') process.exitCode = 1
} finally {
  queue.close()
}

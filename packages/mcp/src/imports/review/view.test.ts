import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ConversionResult } from '@pascal-app/core/import-contract'
import { WorkspaceItems } from '../../storage/workspace-items'
import { attemptDir } from '../contract'
import type { ImportQueue } from '../queue/store'
import { GIT_SHA, insertQueuedJob, openQueue, tempDir } from '../queue/test-support/fixtures'
import { cannedRunner } from '../queue/test-support/runners'
import { ImportWorker } from '../worker/loop'
import type { ConverterRunner } from '../worker/runner'
import { publishImportJob } from './publish'
import { importReview, MAX_REPORT_ENTRIES, MAX_REPORT_TEXT } from './view'

setDefaultTimeout(60_000)

let dir: string
let cleanup: () => void
let databasePath: string
let queue: ImportQueue

beforeEach(async () => {
  ;({ dir, cleanup } = tempDir('import-view-'))
  databasePath = join(dir, 'scenes.db')
  queue = await openQueue(databasePath)
})

afterEach(() => {
  queue.close()
  cleanup()
})

type Report = ConversionResult['report']

/** The canned runner (a test runner; no converter runs), its report changed before it "exits". */
function reporting(change: (report: Report) => void): ConverterRunner {
  const canned = cannedRunner('succeed')
  return {
    ...canned,
    async start(request, roots) {
      const running = await canned.start(request, roots)
      const path = join(roots.attemptRoot, 'result.json')
      const result = JSON.parse(readFileSync(path, 'utf8')) as ConversionResult
      change(result.report)
      writeFileSync(path, JSON.stringify(result))
      return running
    },
  }
}

async function reviewed(runner: ConverterRunner) {
  const { jobId } = await insertQueuedJob(queue, {
    files: [{ path: 'Synthetic cube.obj', content: 'synthetic source' }],
  })
  await new ImportWorker({ queue, runner, applicationGitSha: GIT_SHA }).runOnce()
  expect(queue.getJob(jobId)!.state).toBe('review_ready')
  return jobId
}

describe('the review view', () => {
  test("shows each model's measurement and bounds, and the report's units, coverage and warnings, paths masked", async () => {
    const jobId = await reviewed(
      reporting((report) => {
        report.units = {
          source: { system: 'mm', metresPerUnit: 0.001, evidence: 'file-header' },
          normalizedTo: 'metres-y-up',
          normalizations: [{ kind: 'scale', value: '0.001' }],
        }
        report.hierarchy = 'top-level-entities'
        report.coverage = [
          { kind: 'solid', count: 3, accounting: 'in-output' },
          { kind: 'text', count: 1, accounting: 'reported-dropped' },
        ]
        report.warnings = [
          { code: 'text_dropped', severity: 'review', message: 'One text entity was not kept.' },
          { code: 'image_missing', severity: 'info', message: 'Could not read /work/in/wood.png' },
        ]
      }),
    )
    const view = await importReview(queue, jobId)
    expect(view?.report).toEqual({
      units: {
        system: 'mm',
        metresPerUnit: 0.001,
        evidence: 'file-header',
        normalizations: [{ kind: 'scale', value: '0.001' }],
      },
      hierarchy: 'top-level-entities',
      coverage: [
        { kind: 'solid', count: 3, accounting: 'in-output' },
        { kind: 'text', count: 1, accounting: 'reported-dropped' },
      ],
      warnings: [
        { code: 'text_dropped', severity: 'review', message: 'One text entity was not kept.' },
        { code: 'image_missing', severity: 'info', message: 'Could not read <path>' },
      ],
      truncated: false,
    })
    const [model] = view!.outputs
    expect(model).toMatchObject({ role: 'master', publishes: true, preview: { state: 'missing' } })
    expect(model!.measured.maxTriangles).toBe(12)
    expect(model!.bounds).toEqual({ min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] })
    expect(JSON.stringify(view)).not.toContain(dir)
  })

  test('cuts long lists and long text, and says so', async () => {
    const jobId = await reviewed(
      reporting((report) => {
        report.warnings = Array.from({ length: MAX_REPORT_ENTRIES + 10 }, (_, i) => ({
          code: `w${i}`,
          severity: 'info' as const,
          message: 'x'.repeat(MAX_REPORT_TEXT * 2),
        }))
      }),
    )
    const report = (await importReview(queue, jobId))!.report!
    expect(report.warnings).toHaveLength(MAX_REPORT_ENTRIES)
    expect(report.warnings[0]!.message).toHaveLength(MAX_REPORT_TEXT)
    expect(report.truncated).toBe(true)
  })

  test('shows no report when result.json changed on disk after it was recorded', async () => {
    const jobId = await reviewed(cannedRunner('succeed'))
    const attempt = queue.listAttempts(jobId).findLast((a) => a.state === 'succeeded')!
    const path = `${attemptDir(queue.root, jobId, attempt.id)}/result.json`
    const result = JSON.parse(readFileSync(path, 'utf8')) as ConversionResult
    result.report.warnings = [{ code: 'forged', severity: 'info', message: 'not recorded' }]
    chmodSync(path, 0o640)
    writeFileSync(path, JSON.stringify(result))
    const view = await importReview(queue, jobId)
    expect(view?.report).toBeNull()
    expect(view?.outputs).toHaveLength(1)
  })

  test('keeps only the published item once retention has released the files', async () => {
    const jobId = await reviewed(cannedRunner('succeed'))
    const published = await publishImportJob(queue, new WorkspaceItems(databasePath), jobId)
    expect(published.ok).toBe(true)
    expect(await importReview(queue, jobId)).toEqual({
      publishedItemId: published.ok ? published.itemId : null,
      outputs: [],
      report: null,
    })
  })
})

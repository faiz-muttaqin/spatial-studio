import { type ConversionReport, ConversionResultSchema } from '@pascal-app/core/import-contract'
import { attemptDir } from '../contract'
import { attemptFileKey, type ImportFileRow, type ImportQueue } from '../queue/store'
import { readBounded } from '../worker/attempt'
import { MAX_RESULT_BYTES } from '../worker/supervisor'
import type { ModelRole } from './admission'
import type { PreviewMissing } from './preview'
import { type ReviewRecord, readReviewRecord } from './record'

/** At most this many entries of each list in the report summary, and this many characters of text. */
export const MAX_REPORT_ENTRIES = 50
export const MAX_REPORT_TEXT = 300

/**
 * The converter report's facts a person checks before publishing: units, structure, what was kept
 * or dropped, and warnings. Bounded, with absolute paths masked: `truncated` says a list was cut.
 */
export interface ImportReportSummary {
  units: {
    system: string
    metresPerUnit: number | null
    evidence: ConversionReport['units']['source']['evidence']
    normalizations: { kind: string; value: string }[]
  }
  hierarchy: ConversionReport['hierarchy']
  coverage: ConversionReport['coverage']
  warnings: { code: string; severity: 'info' | 'review' | 'block'; message: string }[]
  truncated: boolean
}

/** What a person or an agent sees of a reviewed job: bounded metadata, no path, no bytes. */
export interface ImportReviewView {
  /** The workspace item publication listed, once published. */
  publishedItemId: string | null
  /** The reviewed models; empty once retention has released them (after publication, by default). */
  outputs: {
    path: string
    role: ModelRole
    bytes: number
    sha256: string
    /** The one publication lists. */
    publishes: boolean
    /** What admission measured, on the budget's dimensions (`maxTriangles` is the triangle count). */
    measured: ReviewRecord['models'][number]['measured']
    /** In metres, Y up. */
    bounds: ReviewRecord['models'][number]['bounds']
    preview:
      | { state: 'ready'; bytes: number; sha256: string }
      | { state: 'missing'; reason: PreviewMissing; detail: string }
  }[]
  /** The converter's report, while retention keeps it (null after publication, by default). */
  report: ImportReportSummary | null
}

const REVIEWED = new Set(['review_ready', 'publishing', 'published'])

/** Converter-written text: an absolute path is masked, as the agent tools mask error details. */
const text = (value: string) =>
  value
    .replace(/(^|[\s'"(=:])(?:[A-Za-z]:[\\/]|\/)[^\s'")]*/g, '$1<path>')
    .slice(0, MAX_REPORT_TEXT)

/**
 * The attempt's `result.json`, read back from its recorded file like `review.json`: present, the
 * hash recorded, and the contract's shape. Null otherwise.
 */
async function readReport(
  root: string,
  jobId: string,
  attemptId: string,
  files: readonly ImportFileRow[],
): Promise<ImportReportSummary | null> {
  const row = files.find(
    (f) =>
      f.attempt_id === attemptId &&
      f.state === 'present' &&
      f.manifest_path === attemptFileKey(attemptId, 'result.json'),
  )
  if (!row) return null
  const read = await readBounded(
    root,
    `${attemptDir(root, jobId, attemptId)}/result.json`,
    MAX_RESULT_BYTES,
  )
  if (!read || read.sha256 !== row.sha256) return null
  let report: ConversionReport
  try {
    const parsed = ConversionResultSchema.safeParse(JSON.parse(read.data.toString('utf8')))
    if (!parsed.success) return null
    report = parsed.data.report
  } catch {
    return null
  }
  const { normalizations } = report.units
  const lists = [normalizations, report.coverage, report.warnings]
  return {
    units: {
      system: text(report.units.source.system),
      metresPerUnit: report.units.source.metresPerUnit,
      evidence: report.units.source.evidence,
      normalizations: normalizations
        .slice(0, MAX_REPORT_ENTRIES)
        .map((n) => ({ kind: text(n.kind), value: text(n.value) })),
    },
    hierarchy: report.hierarchy,
    coverage: report.coverage
      .slice(0, MAX_REPORT_ENTRIES)
      .map((c) => ({ kind: text(c.kind), count: c.count, accounting: c.accounting })),
    warnings: report.warnings.slice(0, MAX_REPORT_ENTRIES).map((w) => ({
      code: text(w.code),
      severity: w.severity,
      message: text(w.message),
    })),
    truncated: lists.some((list) => list.length > MAX_REPORT_ENTRIES),
  }
}

/** The review of a job that reached review, or null for any other job (or no job). */
export async function importReview(
  queue: ImportQueue,
  jobId: string,
): Promise<ImportReviewView | null> {
  const job = queue.getJob(jobId)
  if (!job || !REVIEWED.has(job.state)) return null
  const attempt = queue.listAttempts(jobId).findLast((a) => a.state === 'succeeded')
  const files = queue.listFiles(jobId)
  const record = attempt && (await readReviewRecord(queue.root, jobId, attempt.id, files))
  return {
    publishedItemId: job.published_item_id,
    outputs: (record?.models ?? []).map((model) => ({
      path: model.path,
      role: model.role,
      bytes: model.bytes,
      sha256: model.sha256,
      publishes: model.publishes,
      measured: model.measured,
      bounds: model.bounds,
      preview:
        model.preview.state === 'ready'
          ? { state: 'ready', bytes: model.preview.bytes, sha256: model.preview.sha256 }
          : model.preview,
    })),
    report: attempt ? await readReport(queue.root, jobId, attempt.id, files) : null,
  }
}

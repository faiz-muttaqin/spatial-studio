import type { ImportQueue } from '../queue/store'
import type { ModelRole } from './admission'
import type { PreviewMissing } from './preview'
import { readReviewRecord } from './record'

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
    preview:
      | { state: 'ready'; bytes: number; sha256: string }
      | { state: 'missing'; reason: PreviewMissing; detail: string }
  }[]
}

const REVIEWED = new Set(['review_ready', 'publishing', 'published'])

/** The review of a job that reached review, or null for any other job (or no job). */
export async function importReview(
  queue: ImportQueue,
  jobId: string,
): Promise<ImportReviewView | null> {
  const job = queue.getJob(jobId)
  if (!job || !REVIEWED.has(job.state)) return null
  const attempt = queue.listAttempts(jobId).findLast((a) => a.state === 'succeeded')
  const record =
    attempt && (await readReviewRecord(queue.root, jobId, attempt.id, queue.listFiles(jobId)))
  return {
    publishedItemId: job.published_item_id,
    outputs: (record?.models ?? []).map((model) => ({
      path: model.path,
      role: model.role,
      bytes: model.bytes,
      sha256: model.sha256,
      publishes: model.publishes,
      preview:
        model.preview.state === 'ready'
          ? { state: 'ready', bytes: model.preview.bytes, sha256: model.preview.sha256 }
          : model.preview,
    })),
  }
}

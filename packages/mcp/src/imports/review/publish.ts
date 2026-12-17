import type { FailureCode } from '@pascal-app/core/import-contract'
import { MAX_PICTURE_BYTES, type WorkspaceItems } from '../../storage/workspace-items'
import { attemptDir, IMPORT_ID, IMPORT_LIMITS, type JobState, transitionJob } from '../contract'
import { immediate } from '../queue/database'
import { boundDetail, tidyJob } from '../queue/housekeeping'
import { attemptFileKey, type ImportFileRow, type ImportQueue } from '../queue/store'
import { readBounded } from '../worker/attempt'
import { admitModel, GLB_MEDIA_TYPE } from './admission'
import { readReviewRecord } from './record'

/** A publication, or why it was refused; the editor's route and the MCP tool answer the same codes. */
export type PublishResult =
  | { ok: true; itemId: string; already: boolean }
  | { ok: false; code: 'not_found' }
  /** The job is not `review_ready`: still in the queue, or already failed, cancelled or expired. */
  | { ok: false; code: 'not_publishable'; state: JobState }
  /** Another call is publishing it now. */
  | { ok: false; code: 'publish_in_progress' }
  /**
   * The job went back: to `failed` when its files changed on disk or were refused again, or to
   * `review_ready` when the library could not be written (a full disk), where it may be retried.
   */
  | {
      ok: false
      code: 'publish_failed'
      state: 'failed' | 'review_ready'
      error: { code: string; detail: string }
    }

/** A file of the job that is gone, changed or refused: publishing it again cannot succeed. */
class Unpublishable extends Error {
  constructor(
    readonly code: FailureCode,
    message: string,
  ) {
    super(message)
  }
}

const errno = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? String(error)

/** A library name from the primary file's name: its last component, without its extension. */
function itemName(files: readonly ImportFileRow[]): string {
  const path = files.find((f) => f.role === 'source')?.manifest_path ?? ''
  const base = path.split('/').at(-1) ?? ''
  const stem = base.lastIndexOf('.') > 0 ? base.slice(0, base.lastIndexOf('.')) : base
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes
  const name = stem.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  return (name || 'Imported model').slice(0, 100)
}

/**
 * What publication lists, read back and checked again: the reviewed attempt's record, the model
 * it marks for publication (its bytes against both recorded hashes, admitted again), the model's
 * preview as the item's picture when it is ready and within the library's picture size, and the
 * size and base offset from the model's own bounds.
 */
async function listing(queue: ImportQueue, jobId: string) {
  const attempt = queue.listAttempts(jobId).at(-1)
  if (attempt?.state !== 'succeeded')
    throw new Unpublishable('internal_error', 'the job has no reviewed attempt')
  const files = queue.listFiles(jobId)
  const record = await readReviewRecord(queue.root, jobId, attempt.id, files)
  const chosen = record?.models.find((m) => m.publishes)
  if (!chosen)
    throw new Unpublishable('manifest_mismatch', 'the review record is missing or changed')
  const dir = attemptDir(queue.root, jobId, attempt.id)
  const recorded = (relativePath: string) =>
    files.find(
      (f) =>
        f.attempt_id === attempt.id &&
        f.state === 'present' &&
        f.manifest_path === attemptFileKey(attempt.id, relativePath),
    )
  const row = recorded(`output/${chosen.path}`)
  const read =
    row &&
    (await readBounded(queue.root, `${dir}/output/${chosen.path}`, IMPORT_LIMITS.maxFileBytes))
  if (!read || read.sha256 !== row?.sha256 || read.sha256 !== chosen.sha256)
    throw new Unpublishable('manifest_mismatch', `output ${chosen.path} is missing or changed`)
  const admitted = admitModel(
    {
      path: chosen.path,
      role: chosen.role,
      mediaType: GLB_MEDIA_TYPE,
      data: read.data,
      sha256: read.sha256,
    },
    true,
  )
  if (!admitted.ok) throw new Unpublishable(admitted.code, admitted.detail)

  let picture: Uint8Array | undefined
  if (chosen.preview.state === 'ready' && chosen.preview.bytes <= MAX_PICTURE_BYTES) {
    const previewRow = recorded(chosen.preview.path)
    const png =
      previewRow &&
      (await readBounded(queue.root, `${dir}/${chosen.preview.path}`, MAX_PICTURE_BYTES))
    if (png && png.sha256 === previewRow?.sha256 && png.sha256 === chosen.preview.sha256)
      picture = png.data
  }
  const { min, max } = admitted.model.bounds
  return {
    model: read.data,
    picture,
    input: {
      name: itemName(files),
      dimensions: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] as [number, number, number],
      offset: [-(min[0] + max[0]) / 2, -min[1], -(min[2] + max[2]) / 2] as [number, number, number],
      scale: 1,
    },
  }
}

/**
 * Publishes a `review_ready` job into the workspace library, `review_ready → publishing →
 * published`, exactly once however often it is called or interrupted:
 *
 * - The claim is one guarded move: of two callers, one publishes and the other is told it is in
 *   progress. A cancel or an expiry that wins first leaves nothing to publish; once publishing,
 *   neither can take the job.
 * - The library entry is content-addressed: its id is a hash of the model's bytes and its listing,
 *   which are fixed by the reviewed files, so writing it again after a crash rewrites the same
 *   bytes and the same listing, never a second item.
 * - A crash leaves the job `publishing`; housekeeping returns it to `review_ready` after 30
 *   minutes, and publishing again completes it.
 * - Then the job's files are tidied at once under its retention (by default all of them go: the
 *   item lives in the library, the rows stay as the record).
 */
export async function publishImportJob(
  queue: ImportQueue,
  library: WorkspaceItems,
  jobId: string,
): Promise<PublishResult> {
  if (!IMPORT_ID.test(jobId)) return { ok: false, code: 'not_found' }
  const claimed = immediate(queue.db, (): PublishResult | null => {
    const job = queue.getJob(jobId)
    if (!job) return { ok: false, code: 'not_found' }
    if (job.state === 'published' && job.published_item_id)
      return { ok: true, itemId: job.published_item_id, already: true }
    if (job.state === 'publishing') return { ok: false, code: 'publish_in_progress' }
    if (job.state !== 'review_ready')
      return { ok: false, code: 'not_publishable', state: job.state }
    transitionJob(queue.db, jobId, 'review_ready', 'publishing', queue.now(), {
      errorCode: null,
      errorDetail: null,
    })
    return null
  })
  if (claimed) return claimed
  queue.step('publish:claimed')

  let itemId: string
  try {
    const { model, picture, input } = await listing(queue, jobId)
    const item = await library.save(input, model, picture)
    if (!item) throw new Unpublishable('converter_output_invalid', 'the library refused the model')
    itemId = item.id
  } catch (error) {
    return giveBack(queue, jobId, error)
  }
  queue.step('publish:listed')

  const committed = immediate(queue.db, () =>
    transitionJob(queue.db, jobId, 'publishing', 'published', queue.now(), {
      publishedItemId: itemId,
    }),
  )
  if (!committed) {
    // Housekeeping returned a publication that outlived its 30 minutes; publishing again rewrites
    // the same entry and records it.
    const state = queue.getJob(jobId)?.state
    return state ? { ok: false, code: 'not_publishable', state } : { ok: false, code: 'not_found' }
  }
  queue.step('publish:committed')
  tidyJob(queue, jobId, queue.now())
  return { ok: true, itemId, already: false }
}

/**
 * Ends a publication that could not finish: `failed` when the job's files are gone, changed or
 * refused, else back to `review_ready` (a full disk, say) to be published again.
 */
function giveBack(queue: ImportQueue, jobId: string, error: unknown): PublishResult {
  const now = queue.now()
  const unpublishable = error instanceof Unpublishable
  const outcome = {
    code: unpublishable ? error.code : 'internal_error',
    detail: boundDetail(
      unpublishable ? error.message : `the library could not be written: ${errno(error)}`,
    ),
  }
  const state = unpublishable ? 'failed' : 'review_ready'
  const moved = immediate(queue.db, () =>
    transitionJob(queue.db, jobId, 'publishing', state, now, {
      errorCode: outcome.code,
      errorDetail: outcome.detail,
      expiresAt: now + queue.finishedRetentionMs,
    }),
  )
  if (!moved) {
    const current = queue.getJob(jobId)?.state
    return current
      ? { ok: false, code: 'not_publishable', state: current }
      : { ok: false, code: 'not_found' }
  }
  return { ok: false, code: 'publish_failed', state, error: outcome }
}

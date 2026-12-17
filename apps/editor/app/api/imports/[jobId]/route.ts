import { FLAT_DRAWING_NEXT, isFlatDrawing } from '@pascal-app/mcp/imports'
import { importReview } from '@pascal-app/mcp/imports/review'
import { guardSceneApiRequest, sceneApiJson, sceneApiPreflight } from '@/lib/scene-api-security'
import { errorResponse, failureResponse } from '../_lib/http'
import { getImportReview } from '../_lib/review'
import { getImportUploadStore } from '../_lib/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ jobId: string }> }

export function OPTIONS(request: Request) {
  return sceneApiPreflight(request)
}

/**
 * The job's state and files, and from review on its converted models, their previews and the
 * published item: bounded metadata, never tokens, disk paths or bytes. A 2D drawing's failed
 * import also answers `next`, the steps get_import_job gives to model it from its plan.
 */
export async function GET(request: Request, { params }: Context) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const { jobId } = await params
  const job = (await getImportUploadStore()).getImportJob(jobId)
  if (!job) return errorResponse(request, 'not_found', 404)
  const review = await importReview((await getImportReview()).queue, jobId)
  return sceneApiJson(request, {
    job: { ...job, review },
    ...(isFlatDrawing(job) ? { next: FLAT_DRAWING_NEXT } : {}),
  })
}

/** Cancels a job that has not reached the queue and deletes what it received. */
export async function DELETE(request: Request, { params }: Context) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const { jobId } = await params
  const cancelled = await (await getImportUploadStore()).cancelImportJob(jobId)
  if (!cancelled.ok) return failureResponse(request, cancelled)
  return sceneApiJson(request, { job: cancelled.job })
}

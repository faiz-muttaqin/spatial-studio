import { guardSceneApiRequest, sceneApiJson, sceneApiPreflight } from '@/lib/scene-api-security'
import { errorResponse, failureResponse } from '../_lib/http'
import { getImportUploadStore } from '../_lib/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ jobId: string }> }

export function OPTIONS(request: Request) {
  return sceneApiPreflight(request)
}

/** The job's state and files: bounded metadata, never tokens, disk paths or bytes. */
export async function GET(request: Request, { params }: Context) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const { jobId } = await params
  const job = (await getImportUploadStore()).getImportJob(jobId)
  if (!job) return errorResponse(request, 'not_found', 404)
  return sceneApiJson(request, { job })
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

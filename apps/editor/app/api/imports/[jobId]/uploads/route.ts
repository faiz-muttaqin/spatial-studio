import { guardSceneApiRequest, sceneApiJson, sceneApiPreflight } from '@/lib/scene-api-security'
import { errorResponse, failureResponse, readJsonObject, withUploadUrl } from '../../_lib/http'
import { getImportUploadStore } from '../../_lib/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function OPTIONS(request: Request) {
  return sceneApiPreflight(request)
}

/**
 * `{ fileId }`: a new capability for a file that has not arrived (its body failed, or its token
 * was lost or expired). Only the job's owner can ask; a failed capability is never reused.
 */
export async function POST(request: Request, { params }: { params: Promise<{ jobId: string }> }) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const body = await readJsonObject(request, 1024)
  if ('error' in body) return errorResponse(request, body.error, body.status)
  const { fileId } = body.value
  if (typeof fileId !== 'string') return errorResponse(request, 'invalid_request', 400)
  const { jobId } = await params
  const issued = await (await getImportUploadStore()).reissueUpload(jobId, fileId)
  if ('ok' in issued) return failureResponse(request, issued)
  return sceneApiJson(request, { upload: withUploadUrl(issued) }, { status: 201 })
}

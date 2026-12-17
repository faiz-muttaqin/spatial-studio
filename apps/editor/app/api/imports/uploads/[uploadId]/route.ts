import { guardSceneApiRequest, sceneApiJson, sceneApiPreflight } from '@/lib/scene-api-security'
import { bearerToken, declaredLength, errorResponse, failureResponse } from '../../_lib/http'
import { getImportUploadStore } from '../../_lib/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function OPTIONS(request: Request) {
  return sceneApiPreflight(request)
}

/**
 * One file's bytes, streamed straight to staging. The proxy's matcher skips this path, because
 * when the proxy runs Next reads the whole body into memory first (and cuts it at
 * `proxyClientMaxBodySize`); so every check is made here, before the body is read. The only
 * credential is the upload capability in `Authorization: Bearer`: a session cookie or the scene
 * API token is not one, and a token in the query is refused rather than ignored.
 */
export async function PUT(request: Request, { params }: { params: Promise<{ uploadId: string }> }) {
  const refuse = (response: Response) => {
    request.body?.cancel().catch(() => {})
    return response
  }
  const guard = guardSceneApiRequest(request, { skipAuth: true, skipRateLimit: true })
  if (guard) return refuse(guard)
  if (new URL(request.url).search !== '')
    return refuse(errorResponse(request, 'query_not_allowed', 400))
  const token = bearerToken(request)
  if (!token) {
    const response = errorResponse(request, 'unauthorized', 401)
    response.headers.set('WWW-Authenticate', 'Bearer')
    return refuse(response)
  }
  const contentLength = declaredLength(request)
  if (contentLength === 'invalid') return refuse(errorResponse(request, 'invalid_request', 400))

  const { uploadId } = await params
  const store = await getImportUploadStore()
  const received = await store.receiveUpload(uploadId, token, request.body, {
    contentLength,
    signal: request.signal,
  })
  if (!received.ok) return failureResponse(request, received)
  return sceneApiJson(
    request,
    { upload: received.upload, job: received.job },
    { status: received.replay ? 200 : 201 },
  )
}

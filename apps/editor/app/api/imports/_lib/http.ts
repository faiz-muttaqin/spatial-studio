import type { IssuedUpload, UploadErrorCode, UploadFailure } from '@pascal-app/mcp/imports/upload'
import { readBodyWithin } from '@/lib/artifact-upload-limit'
import { sceneApiJson } from '@/lib/scene-api-security'
import { sessionPrincipal } from '@/lib/self-host-auth'

const STATUS: Record<UploadErrorCode, number> = {
  invalid_request: 400,
  invalid_path: 400,
  path_collision: 400,
  primary_count: 400,
  too_many_files: 400,
  too_many_jobs: 429,
  too_many_uploads: 429,
  file_too_large: 413,
  job_too_large: 413,
  not_found: 404,
  invalid_token: 401,
  token_expired: 401,
  upload_in_progress: 409,
  upload_closed: 409,
  job_not_uploading: 409,
  file_present: 409,
  not_cancellable: 409,
  too_large: 413,
  length_mismatch: 400,
  sha256_mismatch: 422,
  insufficient_storage: 507,
  stalled: 408,
  aborted: 400,
  write_failed: 500,
}

export function failureResponse(request: Request, failure: UploadFailure): Response {
  const response = sceneApiJson(
    request,
    failure.detail === undefined
      ? { error: failure.code }
      : { error: failure.code, detail: failure.detail },
    { status: STATUS[failure.code] },
  )
  if (failure.code === 'invalid_token' || failure.code === 'token_expired')
    response.headers.set('WWW-Authenticate', 'Bearer error="invalid_token"')
  // A body slot frees within seconds; a job slot when an upload finishes or lapses.
  if (failure.code === 'too_many_uploads') response.headers.set('Retry-After', '5')
  if (failure.code === 'too_many_jobs') response.headers.set('Retry-After', '60')
  return response
}

export const errorResponse = (request: Request, error: string, status: number) =>
  sceneApiJson(request, { error }, { status })

/**
 * Who declared the job. The guard has already let the request in, so without a session it holds
 * the scene API token, or, with no token configured, the instance is open to its local operator.
 */
export function importPrincipal(request: Request): 'admin' | 'scene-token' {
  if (sessionPrincipal(request)) return 'admin'
  return process.env.PASCAL_SCENE_API_TOKEN ? 'scene-token' : 'admin'
}

export const withUploadUrl = (upload: IssuedUpload) => ({
  ...upload,
  url: `/api/imports/uploads/${upload.uploadId}`,
})

/**
 * `Authorization: Bearer <token>` only (the scheme in any case, as RFC 7235 has it); a capability
 * is never read from a query or a cookie.
 */
export function bearerToken(request: Request): string | null {
  const match = /^Bearer ([A-Za-z0-9_-]{1,128})$/i.exec(request.headers.get('authorization') ?? '')
  return match?.[1] ?? null
}

/** The declared body length, absent for a chunked body, or 'invalid' when it is not a number. */
export function declaredLength(request: Request): number | undefined | 'invalid' {
  const header = request.headers.get('content-length')
  if (header === null) return undefined
  return /^\d{1,15}$/.test(header) ? Number(header) : 'invalid'
}

/** Reads a small JSON object body, or answers why not. */
export async function readJsonObject(
  request: Request,
  limit: number,
): Promise<{ value: Record<string, unknown> } | { error: string; status: number }> {
  if (!request.headers.get('content-type')?.startsWith('application/json'))
    return { error: 'unsupported_media_type', status: 415 }
  const bytes = await readBodyWithin(request, limit)
  if (!bytes) return { error: 'too_large', status: 413 }
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes))
    if (value && typeof value === 'object' && !Array.isArray(value)) return { value }
  } catch {}
  return { error: 'invalid_request', status: 400 }
}

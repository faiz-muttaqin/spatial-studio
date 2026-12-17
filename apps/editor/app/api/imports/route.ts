import { IMPORT_LIMITS } from '@pascal-app/mcp/imports'
import type { CreateImportJobRequest } from '@pascal-app/mcp/imports/upload'
import { guardSceneApiRequest, sceneApiJson, sceneApiPreflight } from '@/lib/scene-api-security'
import {
  errorResponse,
  failureResponse,
  importPrincipal,
  readJsonObject,
  withUploadUrl,
} from './_lib/http'
import { getImportUploadStore } from './_lib/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Room for the most declarations a job may have, each with a long path. */
const MAX_DECLARATION_BYTES = 128 * 1024

export function OPTIONS(request: Request) {
  return sceneApiPreflight(request)
}

/**
 * The caller's recent imports, newest first, and the limits a declaration must meet, so a browser
 * can check a selection before declaring it. Jobs are scoped to the caller's principal: the
 * signed-in session never lists the scene token's jobs, nor the other way round.
 */
export async function GET(request: Request) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const jobs = (await getImportUploadStore()).listImportJobs(importPrincipal(request))
  return sceneApiJson(request, { jobs, limits: IMPORT_LIMITS })
}

/**
 * Declares an import: `{ profile, files: [{ path, role, bytes, sha256? }] }`. Answers the job and,
 * once only, one upload capability per file, to be sent as `Authorization: Bearer <token>` with a
 * `PUT` of the file's bytes to its `url`.
 */
export async function POST(request: Request) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const body = await readJsonObject(request, MAX_DECLARATION_BYTES)
  if ('error' in body) return errorResponse(request, body.error, body.status)
  const store = await getImportUploadStore()
  const created = await store.createImportJob({
    ...(body.value as unknown as CreateImportJobRequest),
    principal: importPrincipal(request),
  })
  if (!created.ok) return failureResponse(request, created)
  return sceneApiJson(
    request,
    { job: created.job, uploads: created.uploads.map(withUploadUrl) },
    { status: 201 },
  )
}

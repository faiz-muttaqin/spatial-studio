import { publishImportJob } from '@pascal-app/mcp/imports/review'
import { guardSceneApiRequest, sceneApiJson, sceneApiPreflight } from '@/lib/scene-api-security'
import { getImportReview } from '../../_lib/review'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ jobId: string }> }

export function OPTIONS(request: Request) {
  return sceneApiPreflight(request)
}

/**
 * Publishes a reviewed job into the workspace library, exactly once: a published job answers its
 * item again. The same store function, and the same refusal codes, as MCP `publish_import_job`.
 */
export async function POST(request: Request, { params }: Context) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const { jobId } = await params
  const { queue, library } = await getImportReview()
  const published = await publishImportJob(queue, library, jobId)
  if (published.ok)
    return sceneApiJson(request, {
      job: { id: jobId, state: 'published', itemId: published.itemId },
      already: published.already,
    })
  switch (published.code) {
    case 'not_found':
      return sceneApiJson(request, { error: published.code }, { status: 404 })
    case 'not_publishable':
      return sceneApiJson(
        request,
        { error: published.code, detail: published.state },
        { status: 409 },
      )
    case 'publish_in_progress':
      return sceneApiJson(request, { error: published.code }, { status: 409 })
    case 'publish_failed':
      // A refused or changed file cannot be published (422); a library that could not be written
      // left the job in review, to be published again (503).
      return sceneApiJson(
        request,
        { error: published.code, detail: published.state, cause: published.error.code },
        { status: published.state === 'failed' ? 422 : 503 },
      )
  }
}

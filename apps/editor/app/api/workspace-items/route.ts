import { MAX_ITEM_BYTES } from '@pascal-app/core'
import {
  resolveDefaultDatabasePath,
  WorkspaceItems,
  workspaceItemInput,
} from '@pascal-app/mcp/storage'
import { readBodyWithin } from '@/lib/artifact-upload-limit'
import { guardSceneApiRequest, sceneApiJson } from '@/lib/scene-api-security'

const library = () => new WorkspaceItems(resolveDefaultDatabasePath())

export async function GET(request: Request) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  return sceneApiJson(request, { items: await library().list() })
}

export async function POST(request: Request) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const invalid = () => sceneApiJson(request, { error: 'invalid_item' }, { status: 400 })
  const contentType = request.headers.get('content-type')
  if (!contentType?.startsWith('multipart/form-data;')) return invalid()
  const bytes = await readBodyWithin(request, MAX_ITEM_BYTES + 300 * 1024)
  if (!bytes) return sceneApiJson(request, { error: 'too_large' }, { status: 413 })
  const form = await new Response(bytes as BodyInit, { headers: { 'content-type': contentType } })
    .formData()
    .catch(() => null)
  // The item's name, size and placement, as JSON text (not scene node metadata).
  const itemJson = form?.get('metadata')
  const model = form?.get('model')
  const picture = form?.get('picture')
  if (
    typeof itemJson !== 'string' ||
    itemJson.length > 2048 ||
    !(model instanceof Blob) ||
    !(picture instanceof Blob)
  )
    return invalid()
  let input
  try {
    input = workspaceItemInput.parse(JSON.parse(itemJson))
  } catch {
    return invalid()
  }
  const item = await library().save(
    input,
    new Uint8Array(await model.arrayBuffer()),
    new Uint8Array(await picture.arrayBuffer()),
  )
  return item ? sceneApiJson(request, { item }, { status: 201 }) : invalid()
}

export async function DELETE(request: Request) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const id = new URL(request.url).searchParams.get('id') ?? ''
  return (await library().unlist(id))
    ? sceneApiJson(request, { id })
    : sceneApiJson(request, { error: 'invalid_id' }, { status: 400 })
}

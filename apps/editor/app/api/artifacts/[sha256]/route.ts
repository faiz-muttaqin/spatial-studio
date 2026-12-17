import { CAPTURE_MAX_SPLAT_ARTIFACT_BYTES, describeSplatPly } from '@pascal-app/core/capture'
import { DiskArtifactStore, resolveDefaultDatabasePath } from '@pascal-app/mcp/storage'
import { artifactMediaType } from '@/lib/artifact-media-type'
import { MAX_ARTIFACT_BYTES, readBodyWithin } from '@/lib/artifact-upload-limit'
import {
  guardSceneApiRequest,
  sceneApiJson,
  sceneApiPreflight,
  validateRateLimit,
  withSceneApiHeaders,
} from '@/lib/scene-api-security'
import {
  isArtifactShared,
  pendingSharedArtifactRefresh,
  refreshSharedArtifactIndexes,
} from '@/lib/scene-sharing'

export const dynamic = 'force-dynamic'

const MAX_CONCURRENT_LARGE_UPLOADS = 2
let largeUploads = 0

export function OPTIONS(request: Request) {
  return sceneApiPreflight(request)
}

export async function GET(request: Request, { params }: { params: Promise<{ sha256: string }> }) {
  // A scene loads one artifact per scripted object; immutable reads stay outside the request budget.
  const guard = guardSceneApiRequest(request, { skipRateLimit: true })
  const { sha256 } = await params
  if (guard) {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return guard
    let shared = await isArtifactShared(sha256)
    const pendingRefresh = pendingSharedArtifactRefresh()
    if (!shared && pendingRefresh) {
      // Joining a rebuild someone already paid for costs no graph loads, so it costs no budget.
      await pendingRefresh
      shared = await isArtifactShared(sha256)
    }
    if (!shared) {
      // Only anonymous misses spend the budget: shared embeds hit the index and stay unlimited.
      const rateError = validateRateLimit(request)
      if (rateError) return rateError
      await refreshSharedArtifactIndexes()
      if (!(await isArtifactShared(sha256))) return guard
    }
  }
  if (!/^[0-9a-f]{64}$/.test(sha256))
    return sceneApiJson(request, { error: 'invalid_hash' }, { status: 400 })
  const bytes = await new DiskArtifactStore(resolveDefaultDatabasePath()).read(sha256)
  if (!bytes) return sceneApiJson(request, { error: 'not_found' }, { status: 404 })
  return withSceneApiHeaders(
    request,
    new Response(bytes as BodyInit, {
      headers: {
        'Content-Type': artifactMediaType(bytes),
        'Cache-Control': 'private, max-age=31536000, immutable',
      },
    }),
  )
}

export async function PUT(request: Request, { params }: { params: Promise<{ sha256: string }> }) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const { sha256 } = await params
  if (!/^[0-9a-f]{64}$/.test(sha256))
    return sceneApiJson(request, { error: 'invalid_hash' }, { status: 400 })
  // A trained splat is larger than any other capture artifact; it asks for its own bound.
  const isSplat = request.headers.get('x-artifact-kind') === 'gaussian-splat'
  const maxBytes = isSplat ? CAPTURE_MAX_SPLAT_ARTIFACT_BYTES : MAX_ARTIFACT_BYTES
  // Large bodies are buffered whole, so only a couple may be in flight at once.
  if (isSplat) {
    if (largeUploads >= MAX_CONCURRENT_LARGE_UPLOADS) {
      const busy = sceneApiJson(request, { error: 'busy' }, { status: 429 })
      busy.headers.set('Retry-After', '10')
      return busy
    }
    largeUploads += 1
  }
  try {
    const bytes = await readBodyWithin(request, maxBytes)
    if (!bytes) {
      return sceneApiJson(request, { error: 'too_large', maxBytes }, { status: 413 })
    }
    if (isSplat) {
      try {
        describeSplatPly(bytes)
      } catch {
        return sceneApiJson(request, { error: 'invalid_splat' }, { status: 400 })
      }
    }
    return await storeArtifact(request, sha256, bytes)
  } finally {
    if (isSplat) largeUploads -= 1
  }
}

async function storeArtifact(request: Request, sha256: string, bytes: Uint8Array) {
  try {
    await new DiskArtifactStore(resolveDefaultDatabasePath()).put(sha256, bytes)
  } catch (error) {
    if (error instanceof Error && error.message === 'Artifact hash mismatch') {
      return sceneApiJson(request, { error: 'hash_mismatch' }, { status: 400 })
    }
    throw error
  }
  return sceneApiJson(request, { sha256 })
}

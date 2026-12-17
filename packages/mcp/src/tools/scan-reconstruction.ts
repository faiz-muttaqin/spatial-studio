import type { McpServer } from '@modelcontextprotocol/server'
import { artifactHash } from '@pascal-app/core'
import {
  CAPTURE_BUNDLE_EXTENSION,
  CAPTURE_MAX_KEYFRAMES,
  CaptureBundleError,
  DEPTH_RANGE_FACTOR_MAX,
  DEPTH_RANGE_FACTOR_MIN,
  packCaptureBundle,
} from '@pascal-app/core/capture'
import type { AnyNodeId, ScanNode } from '@pascal-app/core/schema'
import { z } from 'zod'
import { IMPORT_LIMITS } from '../imports/contract'
import type { SceneOperations } from '../operations'
import { ADDITIVE_TOOL_ANNOTATIONS, DESTRUCTIVE_TOOL_ANNOTATIONS } from './annotations'
import { refusalResult, toolError } from './errors'
import type { ImportToolsHost } from './import-jobs'
import { persistencePayload, publishLiveSceneSnapshot } from './live-sync'
import { type CaptureArtifactHost, findScan, shaFromReference } from './scan-tools'

/**
 * Scan reconstruction over MCP (docs/spatial-studio/RECONSTRUCTION.md): a stored capture becomes a
 * model import job, the import worker fuses it into a textured GLB (route `open3d-tsdf`), the person
 * reviews and publishes it as any import, and it is attached as the scan's model layer. The capture
 * never leaves the server: it is packed from the artifact store and handed to the editor's upload
 * store in this process, through the same staging, checks and queue as an uploaded file.
 *
 * MCP-only, like the import tools: it needs the editor's import store and queue.
 */
export type ScanReconstructionHost = {
  imports: ImportToolsHost
  artifacts: CaptureArtifactHost
}

/** The profile a reconstruction is converted under: it allows the simplification it reports. */
const PROFILE = 'balanced'

const JobIdSchema = z.string().max(64).describe('The job id reconstruct_scan returned.')

function result<T extends Record<string, unknown>>(value: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: value,
  }
}

/** The bundle's file name, which names the library item: the scan's name, else its id. */
function bundleName(node: ScanNode): string {
  const label = (node.name ?? '')
    .replace(/[^\p{L}\p{N} ()_-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return `${label || node.id} reconstruction${CAPTURE_BUNDLE_EXTENSION}`
}

function manifestShaOf(node: ScanNode): string | null {
  const url = node.captureSession?.manifestUrl
  return url ? shaFromReference({ uri: url }) : null
}

/** What a reconstruction's GLB says it was made from: its scene's extras, or null for another model. */
function reconstructionOf(
  glb: Uint8Array | null,
): { manifestSha256: string; sessionId: string } | null {
  if (!glb || glb.byteLength < 20) return null
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength)
  const length = view.getUint32(12, true)
  if (view.getUint32(0, true) !== 0x46546c67 || 20 + length > glb.byteLength) return null
  try {
    const document = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + length)))
    const scene = document.scenes?.[document.scene ?? 0]
    const capture = scene?.extras?.method === 'tsdf-fusion' ? scene.extras.capture : null
    return typeof capture?.manifestSha256 === 'string' && typeof capture?.sessionId === 'string'
      ? { manifestSha256: capture.manifestSha256, sessionId: capture.sessionId }
      : null
  } catch {
    return null
  }
}

const NEXT_AFTER_START =
  'The job is queued for the import worker, which fuses it where the deployment runs a worker image with the reconstruction route (elsewhere it fails, saying no converter has that format). Follow it with get_import_job. At `review_ready`, read `review.outputs` (bounds in metres, triangle count) and `review.report.warnings`: every reconstruction is review_required, an estimate of the surfaces the camera saw. Show them to the person; publish_import_job lists the model in the workspace library, then attach_scan_reconstruction makes it this scan’s model layer.'

export function registerScanReconstructionTools(
  server: McpServer,
  operations: SceneOperations,
  host: ScanReconstructionHost,
): void {
  const { imports, artifacts } = host
  const size = (sha256: string) =>
    artifacts.size
      ? artifacts.size(sha256)
      : artifacts.read(sha256).then((bytes) => bytes?.byteLength ?? null)

  server.registerTool(
    'reconstruct_scan',
    {
      title: 'Reconstruct scan',
      description: `Start the reconstruction of a scan's stored capture into a textured 3D model (GLB) on the server: Open3D TSDF fusion of the capture's raw depth with the phone's own poses, in the capture's frame. The capture is packed from this server's artifact store (the tracked, posed keyframes with depth, as many as fit the ${IMPORT_LIMITS.maxFileBytes / (1024 * 1024)} MiB import limit, evenly along the scan; every keyframe left out is counted with the reason) and queued as a model import job; nothing leaves the server and the scene is not changed. Returns \`job\` (id, state) and \`bundle\` (keyframes packed, usable and listed, left out for size, skipped by reason, bytes). Then: get_import_job, review with the person, publish_import_job, attach_scan_reconstruction. \`depthRangeFactor\` (${DEPTH_RANGE_FACTOR_MIN} to ${DEPTH_RANGE_FACTOR_MAX}) multiplies every depth reading: only a factor measured for the capture's device, never a guess. Refusals: scan_not_found, scan_has_no_capture, scan_manifest_missing, manifest_unreadable, no_keyframes, no_depth (no keyframe has stored depth to fuse), artifact_missing, too_large, too_many_jobs, imports_unavailable, import_failed.`,
      inputSchema: z.strictObject({
        scanId: z.string().describe('The scan node id, from list_scans.'),
        maxKeyframes: z
          .number()
          .int()
          .min(2)
          .max(CAPTURE_MAX_KEYFRAMES)
          .optional()
          .describe('At most this many keyframes; as many as fit when omitted.'),
        depthRangeFactor: z
          .number()
          .min(DEPTH_RANGE_FACTOR_MIN)
          .max(DEPTH_RANGE_FACTOR_MAX)
          .optional()
          .describe(
            "The device's measured depth range factor; depth is used as recorded when omitted.",
          ),
      }),
      annotations: ADDITIVE_TOOL_ANNOTATIONS,
    },
    async ({ scanId, maxKeyframes, depthRangeFactor }) => {
      try {
        const node = findScan(operations, scanId)
        const manifestSha256 = manifestShaOf(node)
        if (!manifestSha256)
          return toolError(`Scan ${node.id} has no stored capture manifest to reconstruct from.`, {
            code: 'scan_has_no_capture',
          })
        const manifest = await artifacts.read(manifestSha256)
        if (!manifest)
          return toolError(
            `Scan ${node.id}: its capture manifest is not in this server's artifact store.`,
            { code: 'scan_manifest_missing' },
          )
        let packed: Awaited<ReturnType<typeof packCaptureBundle>>
        try {
          packed = await packCaptureBundle(
            manifest,
            { read: (sha256) => artifacts.read(sha256), size },
            {
              maxBytes: IMPORT_LIMITS.maxFileBytes,
              maxKeyframes,
              depthRangeFactor: depthRangeFactor ?? null,
            },
          )
        } catch (error) {
          if (error instanceof CaptureBundleError)
            return toolError(`Scan ${node.id}: ${error.message}.`, { code: error.code })
          throw error
        }

        let store: Awaited<ReturnType<ImportToolsHost['store']>>
        try {
          store = await imports.store()
        } catch {
          return toolError('The import store could not be opened on this server.', {
            code: 'imports_unavailable',
          })
        }
        const created = await store.createImportJob({
          principal: imports.principal,
          profile: PROFILE,
          files: [
            {
              path: bundleName(node),
              role: 'primary',
              bytes: packed.bytes.length,
              sha256: packed.sha256,
            },
          ],
        })
        if (!created.ok)
          return toolError(created.detail ?? 'The import job could not be created.', {
            code: created.code,
          })
        // The capability never leaves this process: the bundle is the upload's body, here.
        const upload = created.uploads[0]!
        const received = await store.receiveUpload(
          upload.uploadId,
          upload.token,
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(packed.bytes)
              controller.close()
            },
          }),
          { contentLength: packed.bytes.length },
        )
        if (!received.ok) {
          await store.cancelImportJob(created.job.id).catch(() => {})
          return toolError(received.detail ?? 'The capture bundle could not be staged.', {
            code: received.code,
          })
        }
        const skipped: Record<string, number> = {}
        for (const { reason } of packed.skipped) skipped[reason] = (skipped[reason] ?? 0) + 1
        return result({
          scanId: node.id,
          job: { id: created.job.id, state: received.job.state, profile: PROFILE },
          bundle: {
            bytes: packed.bytes.length,
            sha256: packed.sha256,
            keyframes: packed.manifest.keyframes.length,
            keyframesUsable: packed.manifest.keyframesUsable,
            keyframesListed: packed.manifest.keyframesListed,
            leftOutForSize: packed.leftOutForSize,
            skipped,
            depthRangeFactor: packed.manifest.depthRangeFactor,
          },
          next: NEXT_AFTER_START,
        })
      } catch (error) {
        return refusalResult(error)
      }
    },
  )

  server.registerTool(
    'attach_scan_reconstruction',
    {
      title: 'Attach scan reconstruction',
      description:
        "Make a published reconstruction the scan's model layer: the scan node's `url` becomes the library model reconstruct_scan's job published, so it draws in the scan's own transform, aligned with the capture's other layers, as a reference to rebuild the editable scene against (it creates no walls). The job must be `published` (publish_import_job), and its model must be a reconstruction of this scan's capture. A model the scan had already is replaced and named in `replaced`; undo restores it. Returns `scanId`, `url`, `itemId` and where the change was written. Refusals: scan_not_found, scan_has_no_capture, not_found, not_published (with the job's `state`), item_missing, not_a_reconstruction, other_capture, imports_unavailable.",
      inputSchema: z.strictObject({
        scanId: z.string().describe('The scan node id the capture belongs to.'),
        jobId: JobIdSchema,
      }),
      annotations: { ...DESTRUCTIVE_TOOL_ANNOTATIONS, idempotentHint: true },
    },
    async ({ scanId, jobId }) => {
      try {
        const node = findScan(operations, scanId)
        const manifestSha256 = manifestShaOf(node)
        if (!manifestSha256)
          return toolError(`Scan ${node.id} has no stored capture to attach a reconstruction to.`, {
            code: 'scan_has_no_capture',
          })
        let review: Awaited<ReturnType<ImportToolsHost['review']>>
        try {
          review = await imports.review()
        } catch {
          return toolError('The import store could not be opened on this server.', {
            code: 'imports_unavailable',
          })
        }
        const job = review.queue.getJob(jobId)
        if (!job) return toolError('No import job has that id.', { code: 'not_found' })
        if (job.state !== 'published' || !job.published_item_id)
          return toolError(
            `The job is ${job.state}: review it with get_import_job and publish it with publish_import_job first.`,
            { code: 'not_published', state: job.state },
          )
        const [item] = await review.library.catalog([]).byId([job.published_item_id])
        const modelSha = item ? artifactHash(item.src) : null
        if (!item || !modelSha)
          return toolError('The published model is no longer in the workspace library.', {
            code: 'item_missing',
          })
        const made = reconstructionOf(await artifacts.read(modelSha))
        if (!made)
          return toolError("That job's model is not a scan reconstruction.", {
            code: 'not_a_reconstruction',
          })
        if (made.manifestSha256 !== manifestSha256)
          return toolError(
            `That reconstruction was made from another capture, not the one scan ${node.id} shows.`,
            { code: 'other_capture' },
          )
        const previous = node.url
        operations.updateNode(
          node.id as AnyNodeId,
          {
            url: item.src,
            layers: { ...node.layers, model: true },
          } as Partial<ScanNode>,
        )
        const persistence = await publishLiveSceneSnapshot(operations, 'attach_scan_reconstruction')
        return result({
          scanId: node.id,
          url: item.src,
          itemId: item.id,
          ...(previous && previous !== item.src ? { replaced: previous } : {}),
          ...persistencePayload(persistence),
          note: "The model is in the capture's frame and drawn in the scan's own transform, so it lines up with the capture's other layers. It is an estimate: rebuild walls, floor and openings against it with the person, and check dimensions on site.",
        })
      } catch (error) {
        return refusalResult(error)
      }
    },
  )
}

import { z } from 'zod'
import { sha256Hex } from '../lib/sha256'
import {
  type CaptureSessionManifestV2,
  CaptureSessionManifestV2Schema,
  type CaptureStreamDescriptor,
} from './schema'
import {
  CAPTURE_MAX_ARTIFACT_BYTES,
  CAPTURE_MAX_KEYFRAMES,
  type DepthKeyframe,
  DepthKeyframeIndexSchema,
  type RgbKeyframe,
  RgbKeyframeIndexSchema,
  Sha256HexSchema,
} from './streams'
import { type ZipEntry, zipStoreStream } from './zip-store'

/**
 * A stored capture packed for one reconstruction (docs/spatial-studio/RECONSTRUCTION.md): the one
 * source file of a reconstruction import job. A stored zip (no compression) holding
 *
 *     bundle.json          what was packed: this format, the capture manifest's hash, the keyframes
 *                          chosen and the depth range factor
 *     manifest.json        the capture manifest, byte for byte as stored
 *     artifacts/<sha256>   every artifact those keyframes need, byte for byte as stored
 *
 * Nothing is rewritten: the stored indexes keep listing every keyframe, and `bundle.json` says which
 * of them the bundle carries. The reconstruction adapter checks every artifact against its name.
 */

export const CAPTURE_BUNDLE_FORMAT = 'spatial-studio-capture-bundle'
/** The extension the import worker routes to reconstruction. */
export const CAPTURE_BUNDLE_EXTENSION = '.scanbundle'
export const CAPTURE_BUNDLE_MANIFEST = 'bundle.json'
export const CAPTURE_BUNDLE_CAPTURE_MANIFEST = 'manifest.json'
export const CAPTURE_BUNDLE_ARTIFACT_DIR = 'artifacts'

/**
 * A device's range bias, as one factor applied to every depth reading. Outside this band it is
 * a broken calibration, not a bias (the measured iPad factor was 1.0174).
 */
export const DEPTH_RANGE_FACTOR_MIN = 0.8
export const DEPTH_RANGE_FACTOR_MAX = 1.2

export const CaptureBundleManifestSchema = z.strictObject({
  format: z.literal(CAPTURE_BUNDLE_FORMAT),
  version: z.literal(1),
  /** SHA-256 of `manifest.json`: the stored capture manifest's own artifact hash. */
  captureManifestSha256: Sha256HexSchema,
  sessionId: z.string().min(1),
  /** Ids of the rgb keyframes the bundle carries, in index order. */
  keyframes: z.array(z.string().min(1)).min(1).max(CAPTURE_MAX_KEYFRAMES),
  /** Keyframes the index lists, and how many of them could be fused (tracked, posed, with depth). */
  keyframesListed: z.number().int().nonnegative(),
  keyframesUsable: z.number().int().nonnegative(),
  depthRangeFactor: z.number().min(DEPTH_RANGE_FACTOR_MIN).max(DEPTH_RANGE_FACTOR_MAX).nullable(),
})
export type CaptureBundleManifest = z.infer<typeof CaptureBundleManifestSchema>

export type CaptureBundleErrorCode =
  | 'manifest_unreadable'
  | 'no_keyframes'
  | 'no_depth'
  | 'artifact_missing'
  | 'too_large'

export class CaptureBundleError extends Error {
  readonly code: CaptureBundleErrorCode
  constructor(code: CaptureBundleErrorCode, message: string) {
    super(message)
    this.name = 'CaptureBundleError'
    this.code = code
  }
}

/** Reads stored artifacts by hash; the disk artifact store has this shape. */
export type CaptureBundleSource = {
  read(sha256: string): Promise<Uint8Array | null>
  size(sha256: string): Promise<number | null>
}

export type CaptureBundleSkipReason =
  | 'not-tracking'
  | 'no-pose'
  | 'no-intrinsics'
  | 'no-depth'
  | 'artifact-missing'

export type PackedCaptureBundle = {
  bytes: Uint8Array
  sha256: string
  manifest: CaptureBundleManifest
  /** Keyframes that cannot be fused, with the reason; never dropped silently. */
  skipped: Array<{ keyframeId: string; reason: CaptureBundleSkipReason }>
  /** Usable keyframes left out so the bundle stays within `maxBytes`, evenly along the scan. */
  leftOutForSize: number
}

export type PackCaptureBundleOptions = {
  /** The bundle's size limit: the import pipeline's per-file limit. */
  maxBytes: number
  /** At most this many keyframes; the contract's 300 when omitted. */
  maxKeyframes?: number
  depthRangeFactor?: number | null
}

const SHA256_AT_END = /([0-9a-f]{64})(?:[?#].*)?$/
const textEncoder = new TextEncoder()

function shaOf(reference: { uri?: string; sha256?: string } | undefined): string | null {
  if (!reference) return null
  if (reference.sha256 && /^[0-9a-f]{64}$/.test(reference.sha256)) return reference.sha256
  return reference.uri?.match(SHA256_AT_END)?.[1] ?? null
}

/** Bytes a stored zip spends on one entry besides its data: local header and central record. */
const zipEntryOverhead = (name: string) => 30 + 46 + 2 * textEncoder.encode(name).length
const ZIP_END_RECORD = 22
const artifactName = (sha256: string) => `${CAPTURE_BUNDLE_ARTIFACT_DIR}/${sha256}`

/** `count` items evenly along the list, first and last included. */
function evenPick<T>(items: readonly T[], count: number): T[] {
  if (count >= items.length) return [...items]
  if (count === 1) return [items[Math.floor((items.length - 1) / 2)]!]
  return Array.from(
    { length: count },
    (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]!,
  )
}

type Candidate = { keyframe: RgbKeyframe; artifacts: Map<string, number> }

async function readJson(source: CaptureBundleSource, sha256: string): Promise<unknown> {
  const size = await source.size(sha256)
  if (size === null)
    throw new CaptureBundleError('artifact_missing', `artifact ${sha256} is not stored`)
  if (size > CAPTURE_MAX_ARTIFACT_BYTES)
    throw new CaptureBundleError('manifest_unreadable', `artifact ${sha256} is over 16 MB`)
  const bytes = await source.read(sha256)
  if (!bytes) throw new CaptureBundleError('artifact_missing', `artifact ${sha256} is not stored`)
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new CaptureBundleError('manifest_unreadable', `artifact ${sha256} is not JSON`)
  }
}

/** A stream's payload and the artifact holding it (null when it is inline). */
async function streamPayload(
  source: CaptureBundleSource,
  stream: CaptureStreamDescriptor | undefined,
): Promise<{ value: unknown; artifact: string | null } | null> {
  if (!stream) return null
  if (stream.inline !== undefined) return { value: stream.inline, artifact: null }
  const sha256 = shaOf(stream.artifact)
  if (!sha256)
    throw new CaptureBundleError(
      'manifest_unreadable',
      `the ${stream.kind} stream names no artifact`,
    )
  return { value: await readJson(source, sha256), artifact: sha256 }
}

/**
 * Packs a stored capture for reconstruction: the tracked, posed keyframes that have depth, as many as
 * fit in `maxBytes` (and `maxKeyframes`), chosen evenly along the scan so the whole path stays
 * covered. Refuses a capture with no such keyframe.
 */
export async function packCaptureBundle(
  manifestBytes: Uint8Array,
  source: CaptureBundleSource,
  options: PackCaptureBundleOptions,
): Promise<PackedCaptureBundle> {
  const depthRangeFactor = options.depthRangeFactor ?? null
  if (
    depthRangeFactor !== null &&
    !(depthRangeFactor >= DEPTH_RANGE_FACTOR_MIN && depthRangeFactor <= DEPTH_RANGE_FACTOR_MAX)
  )
    throw new RangeError(
      `depthRangeFactor must be between ${DEPTH_RANGE_FACTOR_MIN} and ${DEPTH_RANGE_FACTOR_MAX}`,
    )
  let manifest: CaptureSessionManifestV2
  try {
    manifest = CaptureSessionManifestV2Schema.parse(
      JSON.parse(new TextDecoder().decode(manifestBytes)),
    )
  } catch {
    throw new CaptureBundleError(
      'manifest_unreadable',
      'the capture manifest is not a version 2 capture manifest',
    )
  }
  const streamOf = (kind: string) => manifest.streams.find((stream) => stream.kind === kind)

  const rgbPayload = await streamPayload(source, streamOf('rgb-keyframes'))
  const rgb = RgbKeyframeIndexSchema.safeParse(rgbPayload?.value)
  if (!rgbPayload || !rgb.success || rgb.data.frames.length === 0)
    throw new CaptureBundleError('no_keyframes', 'the capture has no readable photo keyframes')
  const depthPayload = await streamPayload(source, streamOf('depth-keyframes'))
  const depth = DepthKeyframeIndexSchema.safeParse(depthPayload?.value)
  if (!depthPayload || !depth.success || depth.data.frames.length === 0)
    throw new CaptureBundleError('no_depth', 'the capture has no readable depth keyframes')
  const motion = await streamPayload(source, streamOf('device-motion'))

  // The indexes and the trajectory travel whole, so the adapter reads them as the capture wrote them.
  const shared = new Map<string, number>()
  for (const artifact of [rgbPayload.artifact, depthPayload.artifact, motion?.artifact ?? null]) {
    if (!artifact) continue
    const size = await source.size(artifact)
    if (size === null)
      throw new CaptureBundleError('artifact_missing', `artifact ${artifact} is not stored`)
    shared.set(artifact, size)
  }

  const depthOf = new Map<string, DepthKeyframe>()
  for (const entry of depth.data.frames)
    if (!depthOf.has(entry.rgbKeyframeId)) depthOf.set(entry.rgbKeyframeId, entry)

  const skipped: PackedCaptureBundle['skipped'] = []
  const candidates: Candidate[] = []
  for (const keyframe of rgb.data.frames) {
    const entry = depthOf.get(keyframe.id)
    const reason: CaptureBundleSkipReason | null =
      keyframe.trackingState !== 'tracking'
        ? 'not-tracking'
        : !keyframe.pose
          ? 'no-pose'
          : !keyframe.intrinsics
            ? 'no-intrinsics'
            : !entry
              ? 'no-depth'
              : null
    if (reason || !entry) {
      skipped.push({ keyframeId: keyframe.id, reason: reason ?? 'no-depth' })
      continue
    }
    const wanted = [keyframe.image, entry.depth, ...(entry.confidence ? [entry.confidence] : [])]
    const artifacts = new Map<string, number>()
    for (const pointer of wanted) {
      const sha256 = shaOf(pointer)
      const size = sha256 ? await source.size(sha256) : null
      if (!sha256 || size === null) break
      artifacts.set(sha256, size)
    }
    if (artifacts.size < new Set(wanted.map((pointer) => shaOf(pointer))).size) {
      skipped.push({ keyframeId: keyframe.id, reason: 'artifact-missing' })
      continue
    }
    candidates.push({ keyframe, artifacts })
  }
  if (candidates.length === 0)
    throw new CaptureBundleError(
      'no_depth',
      'no keyframe is tracked, posed and paired with stored depth, so there is nothing to fuse',
    )

  const captureManifestSha256 = await sha256Hex(manifestBytes)
  const bundleManifest = (chosen: readonly Candidate[]): CaptureBundleManifest => ({
    format: CAPTURE_BUNDLE_FORMAT,
    version: 1,
    captureManifestSha256,
    sessionId: manifest.sessionId,
    keyframes: chosen.map((candidate) => candidate.keyframe.id),
    keyframesListed: rgb.data.frames.length,
    keyframesUsable: candidates.length,
    depthRangeFactor,
  })
  const artifactsOf = (chosen: readonly Candidate[]) => {
    const all = new Map(shared)
    for (const candidate of chosen)
      for (const [sha256, size] of candidate.artifacts) all.set(sha256, size)
    return all
  }
  const sizeOf = (chosen: readonly Candidate[]) => {
    let total =
      ZIP_END_RECORD +
      zipEntryOverhead(CAPTURE_BUNDLE_MANIFEST) +
      textEncoder.encode(JSON.stringify(bundleManifest(chosen))).length +
      zipEntryOverhead(CAPTURE_BUNDLE_CAPTURE_MANIFEST) +
      manifestBytes.length
    for (const [sha256, size] of artifactsOf(chosen))
      total += zipEntryOverhead(artifactName(sha256)) + size
    return total
  }

  // The largest count whose even pick fits, by bisection (the size grows with the count).
  const ceiling = Math.min(options.maxKeyframes ?? CAPTURE_MAX_KEYFRAMES, candidates.length)
  let low = 0
  let high = ceiling
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (sizeOf(evenPick(candidates, middle)) <= options.maxBytes) low = middle
    else high = middle - 1
  }
  if (low === 0)
    throw new CaptureBundleError(
      'too_large',
      `even one keyframe with the capture's indexes is over ${options.maxBytes} bytes`,
    )
  const chosen = evenPick(candidates, low)
  const packed = bundleManifest(chosen)

  const entries: ZipEntry[] = [
    { name: CAPTURE_BUNDLE_MANIFEST, data: textEncoder.encode(JSON.stringify(packed)) },
    { name: CAPTURE_BUNDLE_CAPTURE_MANIFEST, data: manifestBytes },
  ]
  for (const sha256 of [...artifactsOf(chosen).keys()].sort()) {
    const data = await source.read(sha256)
    if (!data) throw new CaptureBundleError('artifact_missing', `artifact ${sha256} disappeared`)
    entries.push({ name: artifactName(sha256), data })
  }
  const bytes = new Uint8Array(await new Response(zipStoreStream(entries)).arrayBuffer())
  if (bytes.length > options.maxBytes)
    throw new CaptureBundleError('too_large', 'an artifact grew after it was measured')
  return {
    bytes,
    sha256: await sha256Hex(bytes),
    manifest: packed,
    skipped,
    leftOutForSize: candidates.length - chosen.length,
  }
}

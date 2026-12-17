/**
 * B0: the scanner's own pipeline on a bundle written by to_bundle.py: contract validation, coloured dense
 * cloud and room proposal, all from packages/core.
 *
 * usage: bun baseline.ts BUNDLE [CLOUD.ply] [--no-conf] [--no-planes | --floor-only]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildDenseCloud,
  CapturePlaneSetSchema,
  CaptureSessionManifestV2Schema,
  DepthKeyframeIndexSchema,
  type DepthFrameInput,
  proposeRoom,
  RgbKeyframeIndexSchema,
  ScanBundleMetadataSchema,
} from '../../../packages/core/src/capture'

const args = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
const dir = args[0] ?? ''
const read = (sha: string) => readFileSync(join(dir, 'artifacts', sha))
const manifest = CaptureSessionManifestV2Schema.parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')))
ScanBundleMetadataSchema.parse(manifest.metadata)
const index = (kind: string) =>
  JSON.parse(read(manifest.streams.find((stream) => stream.kind === kind)?.artifact?.sha256 ?? '').toString())
const rgb = RgbKeyframeIndexSchema.parse(index('rgb-keyframes'))
const poses = new Map(rgb.frames.map((frame) => [frame.id, frame.pose]))
const frames: DepthFrameInput[] = DepthKeyframeIndexSchema.parse(index('depth-keyframes')).frames.map((entry) => {
  const bytes = read(entry.depth.sha256)
  return {
    id: entry.id,
    width: entry.width,
    height: entry.height,
    intrinsics: entry.intrinsics,
    pose: poses.get(entry.rgbKeyframeId) ?? [],
    depth: new Uint16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
    confidence: entry.confidence && !process.argv.includes('--no-conf') ? Uint8Array.from(read(entry.confidence.sha256)) : null,
  }
})
const planes = !process.argv.includes('--no-planes') && manifest.streams.some((stream) => stream.kind === 'plane-set')
  ? CapturePlaneSetSchema.parse(index('plane-set')).planes.filter(
      (plane) => !process.argv.includes('--floor-only') || plane.orientation === 'horizontal-up',
    )
  : null
const t0 = performance.now()
const cloud = buildDenseCloud(frames)
const t1 = performance.now()
const room = proposeRoom({
  planes,
  measurements: null,
  depthFrames: frames,
  walkedPath: JSON.parse(readFileSync(join(dir, 'walked.json'), 'utf8')),
})
const t2 = performance.now()
if (args[1]) {
  const head = `ply\nformat binary_little_endian 1.0\nelement vertex ${cloud.count}\nproperty float x\nproperty float y\nproperty float z\nend_header\n`
  const body = cloud.positions.slice(0, cloud.count * 3)
  writeFileSync(args[1], Buffer.concat([Buffer.from(head), Buffer.from(body.buffer, body.byteOffset, body.byteLength)]))
}
const area = room.polygon
  ? Math.abs(room.polygon.reduce((sum, p, i, all) => {
      const q = all[(i + 1) % all.length] ?? p
      return sum + p[0] * q[1] - q[0] * p[1]
    }, 0)) / 2
  : null
const round = (value: number) => Math.round(value * 1000) / 1000
console.log(
  JSON.stringify({
    cloud_s: round((t1 - t0) / 1000),
    proposal_s: round((t2 - t1) / 1000),
    points: cloud.count,
    method: room.method,
    height: room.height ? round(room.height.value) : null,
    edges: room.edges.map((edge) => round(edge.length)),
    area: area === null ? null : round(area),
    glass: room.edges.filter((edge) => edge.likelyGlass).length,
    confidence: room.edges.map((edge) => edge.confidence),
    polygon: room.polygon?.map((point) => point.map(round)) ?? null,
  }),
)

/**
 * A synthetic room capture for the reconstruction route's tests, in the Android companion's shapes
 * (capture contract v2): a box room 4 m wide (x), 3 m deep (z) and 2.6 m high (y, floor at 0), seen
 * from near its centre by keyframes that turn through a full circle at three pitches. Each keyframe
 * has a PNG photo whose walls carry a 25 cm checker, and raw depth and confidence rendered by casting
 * the same rays at the box, so poses, intrinsics and depth agree exactly.
 */
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { crc32, packCaptureBundle, ScanBundleMetadataSchema } from '@pascal-app/core/capture'

export const ROOM = { min: [-2, 0, -1.5], max: [2, 2.6, 1.5] } as const

const RGB = { width: 160, height: 120, fx: 110, fy: 110, cx: 80, cy: 60 }
const DEPTH = { width: 80, height: 60, fx: 55, fy: 55, cx: 40, cy: 30 }
const FACE_COLOURS: Record<string, [number, number, number]> = {
  '-x': [200, 80, 70],
  '+x': [70, 150, 200],
  '-y': [150, 120, 90],
  '+y': [235, 235, 230],
  '-z': [90, 170, 90],
  '+z': [210, 190, 80],
}

type Vec3 = [number, number, number]

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

function png(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 'ascii')
    out.set(data, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8)
  const rows = Buffer.alloc(height * (1 + width * 3))
  for (let y = 0; y < height; y += 1)
    rows.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (1 + width * 3) + 1)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', new Uint8Array(0)),
  ])
}

/** Where a ray from inside the room leaves it: distance along the ray and the face it meets. */
function hit(origin: Vec3, direction: Vec3): { t: number; face: string } {
  let best = { t: Infinity, face: '' }
  for (let axis = 0; axis < 3; axis += 1) {
    const d = direction[axis]!
    if (Math.abs(d) < 1e-12) continue
    const bound = d > 0 ? ROOM.max[axis]! : ROOM.min[axis]!
    const t = (bound - origin[axis]!) / d
    if (t > 0 && t < best.t) best = { t, face: `${d > 0 ? '+' : '-'}${'xyz'[axis]}` }
  }
  return best
}

/** Camera-to-world, column-major, OpenGL camera axes: yaw about +Y, then pitch about +X. */
function pose(position: Vec3, yaw: number, pitch: number): number[] {
  const [cy, sy, cp, sp] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch)]
  const right: Vec3 = [cy, 0, -sy]
  const up: Vec3 = [sy * sp, cp, cy * sp]
  const back: Vec3 = [sy * cp, -sp, cy * cp]
  return [...right, 0, ...up, 0, ...back, 0, ...position, 1]
}

/** The world direction of an OpenGL camera ray through pixel (x, y), integer pixel centres. */
function ray(m: number[], k: typeof RGB, x: number, y: number): Vec3 {
  const c: Vec3 = [(x - k.cx) / k.fx, (k.cy - y) / k.fy, -1]
  return [0, 1, 2].map((r) => m[r]! * c[0] + m[4 + r]! * c[1] + m[8 + r]! * c[2]) as Vec3
}

function render(m: number[]) {
  const origin: Vec3 = [m[12]!, m[13]!, m[14]!]
  const rgb = new Uint8Array(RGB.width * RGB.height * 3)
  for (let y = 0; y < RGB.height; y += 1)
    for (let x = 0; x < RGB.width; x += 1) {
      const direction = ray(m, RGB, x, y)
      const { t, face } = hit(origin, direction)
      const p = origin.map((o, i) => o + t * direction[i]!)
      // A 25 cm checker in the face's two in-plane coordinates.
      const inPlane = [0, 1, 2].filter((axis) => axis !== 'xyz'.indexOf(face[1]!))
      const odd = inPlane.reduce((sum, axis) => sum + Math.floor(p[axis]! / 0.25), 0) % 2 !== 0
      const base = FACE_COLOURS[face]!
      for (let c = 0; c < 3; c += 1)
        rgb[(y * RGB.width + x) * 3 + c] = Math.round(base[c]! * (odd ? 0.6 : 1))
    }
  const depth = new Uint8Array(DEPTH.width * DEPTH.height * 2)
  const view = new DataView(depth.buffer)
  for (let y = 0; y < DEPTH.height; y += 1)
    for (let x = 0; x < DEPTH.width; x += 1) {
      // The ray's camera z is -1, so its distance is the depth along the optical axis.
      const { t } = hit(origin, ray(m, DEPTH, x, y))
      view.setUint16((y * DEPTH.width + x) * 2, Math.round(t * 1000), true)
    }
  return { photo: png(RGB.width, RGB.height, rgb), depth }
}

export type SyntheticCaptureOptions = {
  keyframes?: number
  /** The depth `kind` every frame declares; `null` leaves it out. */
  depthKind?: 'raw' | 'smoothed' | null
}

/** The capture's manifest and artifacts, as a store the bundle packer reads. */
export function syntheticCapture(options: SyntheticCaptureOptions = {}) {
  const count = options.keyframes ?? 36
  const files = new Map<string, Uint8Array>()
  const put = (bytes: Uint8Array) => {
    const hash = sha(bytes)
    files.set(hash, bytes)
    return { uri: `/api/artifacts/${hash}`, sha256: hash }
  }
  const pitches = [-0.45, 0, 0.45]
  const rgbFrames = []
  const depthFrames = []
  const trajectory = []
  for (let i = 0; i < count; i += 1) {
    const yaw = (2 * Math.PI * i) / count
    const position: Vec3 = [0.3 * Math.cos(yaw), 1.4, 0.3 * Math.sin(yaw)]
    const m = pose(position, yaw, pitches[i % 3]!)
    const { photo, depth } = render(m)
    const id = `kf-${String(i + 1).padStart(4, '0')}`
    const timestamp = (i + 1) * 100_000_000
    rgbFrames.push({
      id,
      timestamp,
      image: put(photo),
      width: RGB.width,
      height: RGB.height,
      intrinsics: { fx: RGB.fx, fy: RGB.fy, cx: RGB.cx, cy: RGB.cy },
      pose: m,
      trackingState: 'tracking',
    })
    depthFrames.push({
      id: `depth-${String(i + 1).padStart(4, '0')}`,
      rgbKeyframeId: id,
      timestamp,
      width: DEPTH.width,
      height: DEPTH.height,
      intrinsics: { fx: DEPTH.fx, fy: DEPTH.fy, cx: DEPTH.cx, cy: DEPTH.cy },
      depth: put(depth),
      confidence: put(new Uint8Array(DEPTH.width * DEPTH.height).fill(255)),
      ...(options.depthKind === null ? {} : { kind: options.depthKind ?? 'raw' }),
    })
    trajectory.push({ segment: 0, timestamp, transform: m })
  }
  // Checked against the contract's schema, as the browser bundle writes its own.
  const metadata = ScanBundleMetadataSchema.parse({
    provider: 'android-arcore',
    appVersion: 'synthetic',
    device: { manufacturer: null, model: null, os: null },
    createdAt: '2026-12-17T00:00:00Z',
    trackingLossCount: 0,
    warnings: [],
    camera: { convention: 'opengl', frame: 'image-readout', sensorOrientationDeg: null },
  })
  const manifest = json({
    schemaVersion: 2,
    sessionId: 'synthetic-room',
    state: 'ready',
    clocks: [{ id: 'device', timebase: 'nanoseconds' }],
    coordinateFrames: [{ id: 'world', convention: 'arcore-world' }],
    streams: [
      {
        id: 'device-motion',
        kind: 'device-motion',
        role: 'deviceMotion',
        frameId: 'world',
        clockId: 'device',
        inline: { coordinateSystem: 'arcore-world', samples: trajectory },
      },
      {
        id: 'rgb-keyframes',
        kind: 'rgb-keyframes',
        role: 'photos',
        frameId: 'world',
        clockId: 'device',
        artifact: {
          id: 'synthetic:rgb',
          mediaType: 'application/json',
          ...put(json({ frames: rgbFrames })),
        },
      },
      {
        id: 'depth-keyframes',
        kind: 'depth-keyframes',
        role: 'depth',
        frameId: 'world',
        clockId: 'device',
        artifact: {
          id: 'synthetic:depth',
          mediaType: 'application/json',
          ...put(json({ frames: depthFrames })),
        },
      },
    ],
    metadata,
  })
  const manifestSha256 = sha(manifest)
  files.set(manifestSha256, manifest)
  return {
    manifest,
    manifestSha256,
    files,
    store: {
      read: async (hash: string) => files.get(hash) ?? null,
      size: async (hash: string) => files.get(hash)?.length ?? null,
    },
  }
}

/** The synthetic capture packed as a reconstruction source, a `.scanbundle`. */
export async function syntheticBundle(options: SyntheticCaptureOptions = {}): Promise<Uint8Array> {
  const capture = syntheticCapture(options)
  const packed = await packCaptureBundle(capture.manifest, capture.store, {
    maxBytes: 16 * 1024 * 1024,
  })
  return packed.bytes
}

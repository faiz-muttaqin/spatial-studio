import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  CAPTURE_BUNDLE_FORMAT,
  CaptureBundleError,
  CaptureBundleManifestSchema,
  packCaptureBundle,
} from './capture-bundle'

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const pointer = (hash: string) => ({ uri: `/api/artifacts/${hash}`, sha256: hash })
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

/** Every entry of a stored zip, read through its central directory. */
function unzip(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = bytes.length - 22
  expect(view.getUint32(end, true)).toBe(0x06054b50)
  const count = view.getUint16(end + 10, true)
  let at = view.getUint32(end + 16, true)
  const out = new Map<string, Uint8Array>()
  for (let i = 0; i < count; i += 1) {
    expect(view.getUint32(at, true)).toBe(0x02014b50)
    expect(view.getUint16(at + 10, true)).toBe(0)
    const size = view.getUint32(at + 20, true)
    const nameLength = view.getUint16(at + 28, true)
    const offset = view.getUint32(at + 42, true)
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength))
    const local = 30 + view.getUint16(offset + 26, true)
    out.set(name, bytes.subarray(offset + local, offset + local + size))
    at += 46 + nameLength
  }
  return out
}

type Capture = {
  manifest: Uint8Array
  files: Map<string, Uint8Array>
  host: { read(h: string): Promise<Uint8Array | null>; size(h: string): Promise<number | null> }
}

/**
 * A synthetic capture of `count` keyframes, each with a JPEG-sized image, 16 x 12 depth and
 * confidence. `paused`, `noDepth` and `missingImage` name keyframes to break.
 */
function capture(
  count: number,
  options: {
    paused?: string[]
    noDepth?: string[]
    missingImage?: string[]
    imageBytes?: number
  } = {},
): Capture {
  const files = new Map<string, Uint8Array>()
  const put = (bytes: Uint8Array) => {
    const hash = sha(bytes)
    files.set(hash, bytes)
    return hash
  }
  const rgbFrames = []
  const depthFrames = []
  const missing: string[] = []
  for (let i = 1; i <= count; i += 1) {
    const id = `kf-${String(i).padStart(4, '0')}`
    const image = new Uint8Array(options.imageBytes ?? 2000).fill(i % 251)
    image.set([0xff, 0xd8, 0xff], 0)
    const imageHash = put(image)
    if (options.missingImage?.includes(id)) missing.push(imageHash)
    rgbFrames.push({
      id,
      timestamp: i * 1_000_000,
      image: pointer(imageHash),
      width: 640,
      height: 480,
      intrinsics: { fx: 500, fy: 500, cx: 320, cy: 240 },
      pose: [...IDENTITY.slice(0, 12), i * 0.1, 1.5, 0, 1],
      trackingState: options.paused?.includes(id) ? 'paused' : 'tracking',
    })
    if (options.noDepth?.includes(id)) continue
    const depth = new Uint8Array(16 * 12 * 2).fill(i % 200)
    const confidence = new Uint8Array(16 * 12).fill(255 - (i % 200))
    depthFrames.push({
      id: `depth-${i}`,
      rgbKeyframeId: id,
      timestamp: i * 1_000_000,
      width: 16,
      height: 12,
      intrinsics: { fx: 12.5, fy: 12.5, cx: 8, cy: 6 },
      depth: pointer(put(depth)),
      confidence: pointer(put(confidence)),
      kind: 'raw',
    })
  }
  for (const hash of missing) files.delete(hash)
  const rgbIndex = put(json({ frames: rgbFrames }))
  const depthIndex = put(json({ frames: depthFrames }))
  const manifest = json({
    schemaVersion: 2,
    sessionId: 'session-1',
    state: 'ready',
    clocks: [{ id: 'device', timebase: 'nanoseconds' }],
    coordinateFrames: [{ id: 'world', convention: 'arcore-world' }],
    streams: [
      {
        id: 'device-motion',
        kind: 'device-motion',
        role: 'deviceMotion',
        frameId: 'world',
        inline: {
          coordinateSystem: 'arcore-world',
          samples: [
            { segment: 0, timestamp: 0, transform: IDENTITY },
            { segment: 0, timestamp: 1, transform: IDENTITY },
          ],
        },
      },
      {
        id: 'rgb-keyframes',
        kind: 'rgb-keyframes',
        role: 'photos',
        frameId: 'world',
        artifact: { id: 'rgb', mediaType: 'application/json', ...pointer(rgbIndex) },
      },
      {
        id: 'depth-keyframes',
        kind: 'depth-keyframes',
        role: 'depth',
        frameId: 'world',
        artifact: { id: 'depth', mediaType: 'application/json', ...pointer(depthIndex) },
      },
    ],
    metadata: { provider: 'android-arcore' },
  })
  return {
    manifest,
    files,
    host: {
      read: async (hash) => files.get(hash) ?? null,
      size: async (hash) => files.get(hash)?.length ?? null,
    },
  }
}

describe('packCaptureBundle', () => {
  test('packs the manifest, the indexes and every chosen keyframe, byte for byte', async () => {
    const scan = capture(6)
    const packed = await packCaptureBundle(scan.manifest, scan.host, { maxBytes: 1 << 20 })
    const entries = unzip(packed.bytes)

    expect(packed.sha256).toBe(sha(packed.bytes))
    expect(entries.get('manifest.json')).toEqual(scan.manifest)
    const bundle = CaptureBundleManifestSchema.parse(
      JSON.parse(new TextDecoder().decode(entries.get('bundle.json'))),
    )
    expect(bundle).toEqual({
      format: CAPTURE_BUNDLE_FORMAT,
      version: 1,
      captureManifestSha256: sha(scan.manifest),
      sessionId: 'session-1',
      keyframes: ['kf-0001', 'kf-0002', 'kf-0003', 'kf-0004', 'kf-0005', 'kf-0006'],
      keyframesListed: 6,
      keyframesUsable: 6,
      depthRangeFactor: null,
    })
    // Two indexes plus image, depth and confidence of six keyframes; the trajectory is inline.
    const artifacts = [...entries.keys()].filter((name) => name.startsWith('artifacts/'))
    expect(artifacts).toHaveLength(2 + 6 * 3)
    for (const name of artifacts) {
      const data = entries.get(name)!
      expect(name).toBe(`artifacts/${sha(data)}`)
      expect(scan.files.get(sha(data))).toEqual(data)
    }
    expect(packed.skipped).toEqual([])
    expect(packed.leftOutForSize).toBe(0)
  })

  test('lists every keyframe it cannot fuse with the reason', async () => {
    const scan = capture(6, {
      paused: ['kf-0002'],
      noDepth: ['kf-0003'],
      missingImage: ['kf-0004'],
    })
    const packed = await packCaptureBundle(scan.manifest, scan.host, { maxBytes: 1 << 20 })
    expect(packed.manifest.keyframes).toEqual(['kf-0001', 'kf-0005', 'kf-0006'])
    expect(packed.manifest.keyframesUsable).toBe(3)
    expect(packed.skipped).toEqual([
      { keyframeId: 'kf-0002', reason: 'not-tracking' },
      { keyframeId: 'kf-0003', reason: 'no-depth' },
      { keyframeId: 'kf-0004', reason: 'artifact-missing' },
    ])
  })

  test('keeps within the byte limit by leaving keyframes out evenly along the scan', async () => {
    const scan = capture(40, { imageBytes: 20_000 })
    const packed = await packCaptureBundle(scan.manifest, scan.host, { maxBytes: 300_000 })
    expect(packed.bytes.length).toBeLessThanOrEqual(300_000)
    const chosen = packed.manifest.keyframes
    expect(chosen.length).toBeGreaterThan(5)
    expect(chosen.length).toBeLessThan(40)
    expect(packed.leftOutForSize).toBe(40 - chosen.length)
    // First and last stay, so the whole walk is covered.
    expect(chosen[0]).toBe('kf-0001')
    expect(chosen.at(-1)).toBe('kf-0040')
    // One more keyframe would not have fitted.
    const more = await packCaptureBundle(scan.manifest, scan.host, {
      maxBytes: 300_000,
      maxKeyframes: chosen.length + 1,
    })
    expect(more.manifest.keyframes.length).toBe(chosen.length)
  })

  test('takes at most maxKeyframes and records the depth range factor', async () => {
    const scan = capture(10)
    const packed = await packCaptureBundle(scan.manifest, scan.host, {
      maxBytes: 1 << 20,
      maxKeyframes: 3,
      depthRangeFactor: 1.0174,
    })
    expect(packed.manifest.keyframes).toEqual(['kf-0001', 'kf-0006', 'kf-0010'])
    expect(packed.manifest.depthRangeFactor).toBe(1.0174)
    expect(packed.leftOutForSize).toBe(7)
  })

  test('is the same archive for the same capture and options', async () => {
    const scan = capture(5)
    const a = await packCaptureBundle(scan.manifest, scan.host, { maxBytes: 1 << 20 })
    const b = await packCaptureBundle(scan.manifest, scan.host, { maxBytes: 1 << 20 })
    expect(a.sha256).toBe(b.sha256)
  })

  test('refuses what it cannot pack, with a code', async () => {
    const code = (promise: Promise<unknown>) =>
      promise.then(
        () => 'packed',
        (error) => (error instanceof CaptureBundleError ? error.code : String(error)),
      )
    const scan = capture(3)
    expect(
      await code(packCaptureBundle(json({ schemaVersion: 1 }), scan.host, { maxBytes: 1e6 })),
    ).toBe('manifest_unreadable')
    expect(
      await code(packCaptureBundle(new Uint8Array([1, 2]), scan.host, { maxBytes: 1e6 })),
    ).toBe('manifest_unreadable')
    const noDepth = capture(3, { noDepth: ['kf-0001', 'kf-0002', 'kf-0003'] })
    expect(await code(packCaptureBundle(noDepth.manifest, noDepth.host, { maxBytes: 1e6 }))).toBe(
      'no_depth',
    )
    const paused = capture(2, { paused: ['kf-0001', 'kf-0002'] })
    expect(await code(packCaptureBundle(paused.manifest, paused.host, { maxBytes: 1e6 }))).toBe(
      'no_depth',
    )
    expect(await code(packCaptureBundle(scan.manifest, scan.host, { maxBytes: 1000 }))).toBe(
      'too_large',
    )
    await expect(
      packCaptureBundle(scan.manifest, scan.host, { maxBytes: 1e6, depthRangeFactor: 2 }),
    ).rejects.toThrow(RangeError)
  })
})

/**
 * The reconstruction adapter (slot/reconstruction/adapter.py) reads a capture bundle before any
 * fusion: every entry stored, every artifact checked against its name, the capture manifest against
 * the bundle's own record of it, and each keyframe as the capture contract defines it. These checks
 * use only Python's standard library, so they run here with any python3; the fusion itself needs the
 * worker image (slot-image.test.ts). Bundles come from core's packCaptureBundle, or are written by
 * hand where a test needs one the packer would never make.
 */
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zipStoreStream } from '@pascal-app/core/capture'
import { ConversionResultSchema, createManifest } from '@pascal-app/core/import-contract'
import { syntheticBundle, syntheticCapture } from './slot/test-support/synthetic-capture'

const CHECK = fileURLToPath(new URL('./slot/test-support/reconstruction-check.py', import.meta.url))
const ADAPTER = fileURLToPath(new URL('./slot/reconstruction/adapter.py', import.meta.url))
const python = spawnSync('python3', ['--version']).status === 0

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const text = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes))

async function zip(entries: Array<[string, Uint8Array]>) {
  const stream = zipStoreStream(entries.map(([name, data]) => ({ name, data })))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** Runs the checks on each bundle; one result per bundle. */
function check(...bundles: Uint8Array[]) {
  const dir = mkdtempSync(join(tmpdir(), 'reconstruction-check-'))
  try {
    const paths = bundles.map((bytes, i) => {
      const path = join(dir, `${i}.scanbundle`)
      writeFileSync(path, bytes)
      return path
    })
    const r = spawnSync('python3', ['-I', '-B', CHECK, ...paths], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(r.stderr)
    return JSON.parse(r.stdout)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

type Frame = Record<string, unknown> & { id: string }

/**
 * A bundle written by hand from a synthetic capture: its indexes and manifest edited, `bundle.json`
 * naming every keyframe (or `keyframes`), and every artifact carried except those in `omit`.
 */
async function handmade(
  edit: {
    rgb?: (frames: Frame[]) => void
    depth?: (frames: Frame[]) => void
    manifest?: (manifest: Record<string, unknown>) => void
    keyframes?: string[]
    omit?: (rgb: Frame[], depth: Frame[]) => string[]
  } = {},
  keyframes = 6,
) {
  const capture = syntheticCapture({ keyframes })
  const manifest = text(capture.manifest)
  const streams = manifest.streams as Array<{
    kind: string
    artifact?: { uri: string; sha256: string }
  }>
  const index = (kind: string) => streams.find((s) => s.kind === kind)!.artifact!
  const rgb = text(capture.files.get(index('rgb-keyframes').sha256)!).frames as Frame[]
  const depth = text(capture.files.get(index('depth-keyframes').sha256)!).frames as Frame[]
  edit.rgb?.(rgb)
  edit.depth?.(depth)
  const artifacts = new Map<string, Uint8Array>()
  for (const frame of rgb) {
    const hash = (frame.image as { sha256: string }).sha256
    artifacts.set(hash, capture.files.get(hash)!)
  }
  for (const frame of depth)
    for (const key of ['depth', 'confidence']) {
      const hash = (frame[key] as { sha256: string }).sha256
      artifacts.set(hash, capture.files.get(hash)!)
    }
  for (const hash of edit.omit?.(rgb, depth) ?? []) artifacts.delete(hash)
  for (const [kind, frames] of [
    ['rgb-keyframes', rgb],
    ['depth-keyframes', depth],
  ] as const) {
    const bytes = json({ frames })
    artifacts.set(sha(bytes), bytes)
    Object.assign(index(kind), { uri: `/api/artifacts/${sha(bytes)}`, sha256: sha(bytes) })
  }
  edit.manifest?.(manifest)
  const manifestBytes = json(manifest)
  const bundle = {
    format: 'spatial-studio-capture-bundle',
    version: 1,
    captureManifestSha256: sha(manifestBytes),
    sessionId: manifest.sessionId,
    keyframes: edit.keyframes ?? rgb.map((frame) => frame.id),
    keyframesListed: rgb.length,
    keyframesUsable: rgb.length,
    depthRangeFactor: null,
  }
  return zip([
    ['bundle.json', json(bundle)],
    ['manifest.json', manifestBytes],
    ...[...artifacts].map(([hash, data]) => [`artifacts/${hash}`, data] as [string, Uint8Array]),
  ])
}

/** The entries of a stored zip by name, from its central directory. */
function entries(
  bytes: Uint8Array,
): Map<string, { data: Uint8Array; local: number; central: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = bytes.length - 22
  let at = view.getUint32(end + 16, true)
  const out = new Map()
  for (let i = 0; i < view.getUint16(end + 10, true); i += 1) {
    const length = view.getUint16(at + 28, true)
    const local = view.getUint32(at + 42, true)
    const start = local + 30 + view.getUint16(local + 26, true)
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + length))
    out.set(name, {
      data: bytes.subarray(start, start + view.getUint32(at + 20, true)),
      local,
      central: at,
    })
    at += 46 + length
  }
  return out
}

describe.skipIf(!python)('the reconstruction adapter reads a capture bundle', () => {
  test('a packed capture: every keyframe accepted, raw depth is measured', async () => {
    const [result] = check(await syntheticBundle({ keyframes: 6 }))
    expect(result).toEqual({
      accepted: ['kf-0001', 'kf-0002', 'kf-0003', 'kf-0004', 'kf-0005', 'kf-0006'],
      provenance: ['measured'],
      refused: {},
      warnings: [],
      depthRangeFactor: null,
    })
  })

  test('smoothed depth is inferred and depth without a kind is unknown', async () => {
    const [smoothed, undeclared] = check(
      await syntheticBundle({ keyframes: 3, depthKind: 'smoothed' }),
      await syntheticBundle({ keyframes: 3, depthKind: null }),
    )
    expect(smoothed.provenance).toEqual(['inferred'])
    expect(undeclared.provenance).toEqual(['unknown'])
  })

  test('each keyframe it cannot use is refused with the reason', async () => {
    const [result] = check(
      await handmade({
        rgb: (frames) => {
          frames[1]!.trackingState = 'paused'
          frames[2]!.pose = [2, ...(frames[2]!.pose as number[]).slice(1)]
          frames[3]!.width = 161
        },
        omit: (rgb, depth) => [(depth[4]!.depth as { sha256: string }).sha256],
      }),
    )
    expect(result.accepted).toEqual(['kf-0001', 'kf-0006'])
    expect(result.refused).toEqual({
      'tracking-paused': 1,
      'pose-not-rigid': 1,
      'image-size-mismatch': 1,
      'depth-missing': 1,
    })
  })

  test('only the tracking segment with the most keyframes is fused', async () => {
    const [result] = check(
      await handmade({
        manifest: (manifest) => {
          const motion = (manifest.streams as Array<Record<string, any>>).find(
            (s) => s.kind === 'device-motion',
          )!
          for (const sample of motion.inline.samples.slice(4)) sample.segment = 1
        },
      }),
    )
    expect(result.accepted).toHaveLength(4)
    expect(result.refused).toEqual({ 'other-tracking-segment': 2 })
    expect(result.warnings[0]).toContain('2 tracking segments')
  })

  test('a bundle that is not one, or is damaged, is refused before anything is fused', async () => {
    const good = await syntheticBundle({ keyframes: 3 })
    const parts = entries(good)
    const rebuild = (change: (name: string, data: Uint8Array) => Uint8Array) =>
      zip([...parts].map(([name, { data }]) => [name, change(name, data)]))
    const artifact = [...parts.keys()].find((name) => name.startsWith('artifacts/'))!

    const compressed = good.slice()
    const view = new DataView(compressed.buffer)
    view.setUint16(parts.get(artifact)!.local + 8, 8, true)
    view.setUint16(parts.get(artifact)!.central + 10, 8, true)

    const results = check(
      new TextEncoder().encode('not a zip'),
      await zip([['readme.txt', json('hello')]]),
      await rebuild((name, data) =>
        name === 'bundle.json' ? json({ ...text(data), format: 'something-else' }) : data,
      ),
      await rebuild((name, data) =>
        name === artifact ? data.map((b, i) => (i ? b : b ^ 1)) : data,
      ),
      await rebuild((name, data) =>
        name === 'manifest.json' ? json({ ...text(data), sessionId: 'another' }) : data,
      ),
      await rebuild((name, data) =>
        name === 'bundle.json' ? json({ ...text(data), depthRangeFactor: 1.5 }) : data,
      ),
      compressed,
      await handmade({ keyframes: ['kf-0001', 'kf-9999'] }),
    )
    expect(results.map((r: { failure: string }) => r.failure)).toEqual(
      Array(8).fill('unsupported_format'),
    )
    expect(results.map((r: { detail: string }) => r.detail)).toEqual([
      'the primary file is not a capture bundle (not a zip archive)',
      "the capture bundle is damaged: unexpected entry 'readme.txt'",
      'the primary file is not a capture bundle (bundle.json names another format)',
      `the capture bundle is damaged: ${artifact} does not match its hash`,
      'the capture bundle is damaged: manifest.json is not the capture manifest bundle.json names',
      'the capture bundle is damaged: the depth range factor must be between 0.8 and 1.2',
      `the capture bundle is damaged: ${artifact} is compressed or encrypted; a bundle stores its entries`,
      'the capture bundle is damaged: bundle.json names keyframes the rgb-keyframes index does not list',
    ])
  })

  test('as a converter: a refused bundle is a failed result the application reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reconstruction-run-'))
    try {
      const input = join(dir, 'input')
      mkdirSync(input)
      mkdirSync(join(dir, 'output'))
      const source = new TextEncoder().encode('not a zip')
      writeFileSync(join(input, 'room.scanbundle'), source)
      const manifest = await createManifest([
        { path: 'room.scanbundle', role: 'primary', bytes: source.length, sha256: sha(source) },
      ])
      writeFileSync(
        join(dir, 'request.json'),
        JSON.stringify({
          contractVersion: '1.0',
          jobId: 'job1',
          attemptId: 'attempt1',
          manifest,
          route: 'auto',
          profile: 'balanced',
          limits: {},
          capabilities: { selfHostedViewerDecoders: false },
          applicationGitSha: '0'.repeat(40),
        }),
      )
      const r = spawnSync('python3', ['-I', '-B', ADAPTER], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          IMPORT_REQUEST_FILE: join(dir, 'request.json'),
          IMPORT_INPUT_ROOT: input,
          IMPORT_ATTEMPT_ROOT: dir,
        },
      })
      expect(r.status, r.stderr).toBe(0)
      const result = ConversionResultSchema.parse(
        JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')),
      )
      expect(result.status).toBe('failed')
      expect(result.failure).toEqual({
        code: 'unsupported_format',
        detail: 'the primary file is not a capture bundle (not a zip archive)',
      })
      expect(result.report.converter.route).toBe('open3d-tsdf')
      expect(result.report.units.source).toEqual({
        system: 'metric',
        metresPerUnit: 1,
        evidence: 'file-header',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

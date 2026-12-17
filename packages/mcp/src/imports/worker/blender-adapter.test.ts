/**
 * The Blender and reconstruction adapters check their input and measure their output in Python,
 * inside the worker, with one shared module (slot/python/import_contract.py). These tests hold its
 * helpers to the application's own code: the
 * manifest hash to core's createManifest, the profile table to resolveProfile, and the GLB figures
 * to inspectEmbeddedGlb, the admission check that runs again before any preview. Needs python3.
 */
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectEmbeddedGlb } from '@pascal-app/core'
import {
  createManifest,
  MASTER_BUDGET,
  type ManifestEntry,
  resolveProfile,
} from '@pascal-app/core/import-contract'
import profiles from './slot/python/profiles.json'

const CHECK = fileURLToPath(new URL('./slot/test-support/adapter-check.py', import.meta.url))
const python = spawnSync('python3', ['--version']).status === 0

function runPython(cases: unknown[]): unknown[] {
  const dir = mkdtempSync(join(tmpdir(), 'adapter-check-'))
  try {
    writeFileSync(join(dir, 'cases.json'), JSON.stringify(cases))
    const r = spawnSync('python3', ['-I', '-B', CHECK, join(dir, 'cases.json')], {
      encoding: 'utf8',
    })
    if (r.status !== 0) throw new Error(r.stderr)
    return JSON.parse(r.stdout)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

/** A GLB from a glTF document and one binary chunk, padded as the format requires. */
function glb(document: object, bin: Buffer): Buffer {
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, ...document }))
  const jsonChunk = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)])
  const binChunk = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)])
  const header = Buffer.alloc(12)
  header.writeUInt32LE(0x46546c67, 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(12 + 8 + jsonChunk.length + 8 + binChunk.length, 8)
  const chunk = (type: number, body: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32LE(body.length, 0)
    head.writeUInt32LE(type, 4)
    return Buffer.concat([head, body])
  }
  return Buffer.concat([header, chunk(0x4e4f534a, jsonChunk), chunk(0x004e4942, binChunk)])
}

/** A triangle: positions (36 bytes) then indices (6 bytes, padded to 8). */
function triangleBin() {
  const bin = Buffer.alloc(44)
  for (const [i, v] of [0, 0, 0, 1, 0, 0, 0, 1, 0].entries()) bin.writeFloatLE(v, i * 4)
  for (const [i, v] of [0, 1, 2].entries()) bin.writeUInt16LE(v, 36 + i * 2)
  return bin
}

const triangle = {
  buffers: [{ byteLength: 44 }],
  bufferViews: [
    { buffer: 0, byteOffset: 0, byteLength: 36 },
    { buffer: 0, byteOffset: 36, byteLength: 6 },
  ],
  accessors: [
    { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
    { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
  ],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
}

/** A PNG of the given size, header only, as the measurement reads no pixels. */
function pngHeader(width: number, height: number) {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'latin1')
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  b.writeUInt8(8, 24)
  b.writeUInt8(6, 25)
  return b
}

const GLBS: Record<string, Buffer> = {
  'one mesh, two instances, one scene': glb(
    {
      ...triangle,
      nodes: [{ mesh: 0 }, { mesh: 0, translation: [2, 0, 0] }],
      scenes: [{ nodes: [0, 1] }],
      scene: 0,
    },
    triangleBin(),
  ),
  'a texture, a skin and an animation with a normalized output': (() => {
    const base = triangleBin()
    const png = pngHeader(64, 32)
    const times = Buffer.alloc(8)
    times.writeFloatLE(0, 0)
    times.writeFloatLE(1, 4)
    const rotations = Buffer.from([0, 0, 0, 127, 0, 0, 0, 127])
    const matrices = Buffer.alloc(128)
    const bin = Buffer.concat([base, png, Buffer.alloc(3), times, rotations, matrices])
    const at = (n: number) => n
    return glb(
      {
        ...triangle,
        buffers: [{ byteLength: bin.length }],
        bufferViews: [
          ...triangle.bufferViews,
          { buffer: 0, byteOffset: at(44), byteLength: png.length },
          { buffer: 0, byteOffset: at(80), byteLength: 8 },
          { buffer: 0, byteOffset: at(88), byteLength: 8 },
          { buffer: 0, byteOffset: at(96), byteLength: 128 },
        ],
        accessors: [
          ...triangle.accessors,
          { bufferView: 3, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
          { bufferView: 4, componentType: 5120, normalized: true, count: 2, type: 'VEC4' },
          { bufferView: 5, componentType: 5126, count: 2, type: 'MAT4' },
        ],
        images: [{ bufferView: 2, mimeType: 'image/png' }],
        textures: [{ source: 0 }],
        materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
        nodes: [{ mesh: 0, skin: 0, children: [1] }, { children: [2] }, {}],
        skins: [{ joints: [1, 2], inverseBindMatrices: 4 }],
        animations: [
          {
            samplers: [{ input: 2, output: 3 }],
            channels: [
              { sampler: 0, target: { node: 1, path: 'rotation' } },
              { sampler: 0, target: { node: 2, path: 'rotation' } },
            ],
          },
        ],
        scenes: [{ nodes: [0] }],
      },
      bin,
    )
  })(),
}

describe.skipIf(!python)('the Blender adapter’s helpers match the application', () => {
  test('profiles.json is resolveProfile for every named profile, and custom ones resolve alike', () => {
    for (const id of ['preserve-detail', 'balanced', 'lightweight-mobile'] as const)
      expect(profiles[id]).toEqual(JSON.parse(JSON.stringify(resolveProfile(id))))
    const custom = {
      id: 'custom' as const,
      tessellation: { linearDeflectionMm: 0.5, angularDeflectionDeg: 10 },
      master: MASTER_BUDGET,
      compression: 'none' as const,
      reduction: 'forbidden' as const,
    }
    const [fromPython] = runPython([{ kind: 'profile', selection: custom }])
    expect(fromPython).toEqual(JSON.parse(JSON.stringify(resolveProfile(custom))))
  })

  test('the manifest hash is the one core computes, Unicode and quotes included', async () => {
    const entries: ManifestEntry[] = [
      { path: 'scene "main".blend', role: 'primary', bytes: 3, sha256: 'a'.repeat(64) },
      { path: 'textures/ñandú €.png', role: 'dependency', bytes: 9, sha256: 'b'.repeat(64) },
      { path: 'lib/🎨 été.blend', role: 'dependency', bytes: 1, sha256: 'c'.repeat(64) },
    ]
    const manifest = await createManifest(entries)
    expect(runPython([{ kind: 'manifest', manifest }])).toEqual([manifest.manifestSha256])
  })

  test('the GLB figures are the admission check’s figures', () => {
    const names = Object.keys(GLBS)
    const fromPython = runPython(
      names.map((name) => ({ kind: 'glb', data: GLBS[name]!.toString('base64') })),
    )
    names.forEach((name, i) => {
      const inspection = inspectEmbeddedGlb(new Uint8Array(GLBS[name]!), MASTER_BUDGET)
      expect(inspection.measured, name).not.toBeNull()
      expect(fromPython[i], name).toEqual(inspection.measured)
    })
    expect(fromPython[0]).toMatchObject({ maxTriangles: 2, maxPrimitives: 2, maxNodes: 3 })
    expect(fromPython[1]).toMatchObject({ maxImageSidePx: 64, maxAnimationChannels: 2 })
  })

  test('a GLB that is not one is converter_output_invalid', () => {
    const bad = Buffer.from('not a glb at all, but longer than a header')
    expect(runPython([{ kind: 'glb', data: bad.toString('base64') }])).toEqual([
      {
        failure: 'converter_output_invalid',
        detail: 'the GLB header or chunk layout is not valid',
      },
    ])
  })

  test('the input is checked in the contract’s order', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adapter-input-'))
    try {
      const input = join(root, 'input')
      mkdirSync(join(input, 'tex'), { recursive: true })
      writeFileSync(join(input, 'model.blend'), 'blend bytes')
      writeFileSync(join(input, 'tex', 'a.png'), 'png bytes')
      const entry = (path: string, content: string, role: 'primary' | 'dependency') => ({
        path,
        role,
        bytes: Buffer.byteLength(content),
        sha256: sha256(content),
      })
      const manifest = await createManifest([
        entry('model.blend', 'blend bytes', 'primary'),
        entry('tex/a.png', 'png bytes', 'dependency'),
      ])
      const request = { contractVersion: '1.0', manifest }
      const verify = (r: object) => ({ kind: 'verify', request: r, inputRoot: input })
      const codes = () =>
        runPython([
          verify(request),
          verify({ ...request, contractVersion: '2.0' }),
          verify({ ...request, manifest: { ...manifest, manifestSha256: 'f'.repeat(64) } }),
        ])
      expect(codes()).toEqual([
        'model.blend',
        expect.objectContaining({ failure: 'contract_version_unsupported' }),
        expect.objectContaining({ failure: 'manifest_mismatch' }),
      ])
      writeFileSync(join(input, 'extra.txt'), 'not in the manifest')
      expect(runPython([verify(request)])).toEqual([
        expect.objectContaining({
          failure: 'manifest_mismatch',
          detail: expect.stringContaining('extra'),
        }),
      ])
      rmSync(join(input, 'extra.txt'))
      writeFileSync(join(input, 'tex', 'a.png'), 'png bytez')
      expect(runPython([verify(request)])).toEqual([
        expect.objectContaining({ failure: 'manifest_mismatch' }),
      ])
      writeFileSync(join(input, 'tex', 'a.png'), 'png bytes')
      symlinkSync('/etc/hosts', join(input, 'tex', 'link'))
      expect(runPython([verify(request)])).toEqual([
        expect.objectContaining({
          failure: 'manifest_mismatch',
          detail: expect.stringContaining('link'),
        }),
      ])
      rmSync(join(input, 'tex', 'link'))
      const notBlend = await createManifest([
        entry('model.blend', 'blend bytes', 'dependency'),
        { ...entry('tex/a.png', 'png bytes', 'primary') },
      ])
      expect(runPython([verify({ ...request, manifest: notBlend })])).toEqual([
        expect.objectContaining({ failure: 'unsupported_format' }),
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

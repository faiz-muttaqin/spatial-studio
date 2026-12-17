import { describe, expect, test } from 'bun:test'
import type {
  BufferAttribute,
  BufferGeometry,
  InterleavedBufferAttribute,
  Object3D,
  Skeleton,
  TypedArray,
} from 'three'
import { type GLTF, GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { F32, GlbBuilder, U16 } from './glb-fixture.test-helpers'
import { inspectEmbeddedGlb } from './workspace-glb'

/**
 * The loader allocation gate of contract §5.2.1, against three's real GLTFLoader: for each case the
 * admission check's loader-array figure must be at least what loading actually keeps, and where the
 * declared accessor figure alone falls short, the test shows it.
 */

const U8 = 5121

function withScene(b: GlbBuilder): GlbBuilder {
  const children = new Set<number>(
    b.json.nodes.flatMap((n: { children?: number[] }) => n.children ?? []),
  )
  b.json.scenes = [
    {
      nodes: b.json.nodes.map((_: unknown, i: number) => i).filter((i: number) => !children.has(i)),
    },
  ]
  b.json.scene = 0
  // Bounds keep the loader from warning; the fixtures' positions are all zero.
  const bound = (id: number | undefined) => {
    if (id !== undefined) Object.assign(b.json.accessors[id], { min: [0, 0, 0], max: [0, 0, 0] })
  }
  for (const mesh of b.json.meshes)
    for (const p of mesh.primitives) {
      bound(p.attributes.POSITION)
      for (const target of p.targets ?? []) bound(target.POSITION)
    }
  return b
}

function load(bytes: Uint8Array): Promise<GLTF> {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  return new Promise((resolve, reject) => new GLTFLoader().parse(buffer, '', resolve, reject))
}

/**
 * The bytes the loaded result holds: every distinct ArrayBuffer behind the geometry, instance
 * attributes and skeletons of every scene (not only the default one) and behind the animation
 * tracks (a bufferView copy counts whole, as it is held whole), plus 16 doubles for each Matrix4 of
 * a skeleton.
 */
function heldBytes(gltf: GLTF): number {
  const buffers = new Set<ArrayBufferLike>()
  const skeletons = new Set<Skeleton>()
  const hold = (array: TypedArray | ArrayLike<number>) => {
    if (ArrayBuffer.isView(array)) buffers.add(array.buffer)
  }
  const attribute = (a: BufferAttribute | InterleavedBufferAttribute) =>
    hold('isInterleavedBufferAttribute' in a ? a.data.array : a.array)
  const visit = (o: Object3D) => {
    for (const key of ['instanceMatrix', 'instanceColor'] as const) {
      const a = (o as Partial<Record<typeof key, BufferAttribute | null>>)[key]
      if (a) attribute(a)
    }
    const geometry = (o as { geometry?: BufferGeometry }).geometry
    if (geometry) {
      for (const a of Object.values(geometry.attributes)) attribute(a)
      for (const list of Object.values(geometry.morphAttributes)) for (const a of list) attribute(a)
      if (geometry.index) attribute(geometry.index)
    }
    const skeleton = (o as { skeleton?: Skeleton }).skeleton
    if (skeleton) skeletons.add(skeleton)
  }
  for (const scene of gltf.scenes) scene.traverse(visit)
  let bytes = 0
  for (const skeleton of skeletons) {
    if (skeleton.boneMatrices) hold(skeleton.boneMatrices)
    bytes += skeleton.boneInverses.length * 16 * 8
  }
  for (const clip of gltf.animations)
    for (const track of clip.tracks) {
      hold(track.times)
      hold(track.values)
    }
  for (const buffer of buffers) bytes += buffer.byteLength
  return bytes
}

async function measure(b: GlbBuilder) {
  const bytes = withScene(b).build()
  const inspection = inspectEmbeddedGlb(bytes)
  expect(inspection.issues).toEqual([])
  const gltf = await load(bytes)
  return { measured: inspection.measured!, held: heldBytes(gltf), gltf }
}

/** One triangle with a two-keyframe rotation animation whose output is the given accessor. */
function rotation(b: GlbBuilder, output: number, channels = 1): GlbBuilder {
  const input = b.accessor({ type: 'SCALAR', count: 2 })
  b.json.animations = [
    {
      channels: Array.from({ length: channels }, () => ({
        sampler: 0,
        target: { node: 0, path: 'rotation' },
      })),
      samplers: [{ input, output }],
    },
  ]
  return b
}

const normalizedRotation = (b: GlbBuilder, extra: Record<string, unknown> = {}) => {
  const output = b.accessor({ type: 'VEC4', componentType: U8, count: 2, ...extra })
  b.json.accessors[output].normalized = true
  return output
}

describe('the loader-array figure bounds what three 0.187 GLTFLoader keeps', () => {
  test('a plain triangle', async () => {
    const { measured, held } = await measure(GlbBuilder.triangle())
    expect(measured.maxLoaderArrayBytes).toBeGreaterThanOrEqual(held)
  })

  test('an 8-byte normalized rotation output becomes a 32-byte Float32Array', async () => {
    const b = GlbBuilder.triangle()
    const { measured, held, gltf } = await measure(rotation(b, normalizedRotation(b)))
    const values = gltf.animations[0]!.tracks[0]!.values
    expect(values).toBeInstanceOf(Float32Array)
    expect(values.byteLength).toBe(32)
    // The review's figure: 36 geometry + 8 times + 8 output.
    expect(measured.maxDecodedAccessorBytes).toBe(52)
    expect(measured.maxLoaderArrayBytes).toBeGreaterThanOrEqual(held)
  })

  test('channels sharing one normalized output each get their own array', async () => {
    const b = GlbBuilder.triangle()
    const { measured, held, gltf } = await measure(rotation(b, normalizedRotation(b), 50))
    const arrays = new Set(gltf.animations[0]!.tracks.map((t) => t.values))
    expect(arrays.size).toBe(50)
    expect(measured.maxAnimationChannels).toBe(50)
    expect(measured.maxDecodedAccessorBytes).toBe(52)
    expect(held).toBeGreaterThan(50 * 32)
    expect(measured.maxLoaderArrayBytes).toBeGreaterThanOrEqual(held)
  })

  test('an interleaved normalized output is expanded over its whole slice', async () => {
    const b = GlbBuilder.triangle()
    const view = b.zeroView(16, { byteStride: 8 })
    const { measured, held, gltf } = await measure(
      rotation(b, normalizedRotation(b, { bufferView: view })),
    )
    // Two 4-byte elements in an 8-byte stride: the loader scales all 16 bytes of the slice.
    expect(gltf.animations[0]!.tracks[0]!.values.byteLength).toBe(64)
    expect(measured.maxLoaderArrayBytes).toBeGreaterThanOrEqual(held)
  })

  test('an interleaved animation input is held as its whole slice', async () => {
    const b = GlbBuilder.triangle()
    const view = b.zeroView(16, { byteStride: 8 })
    const input = b.accessor({ type: 'SCALAR', count: 2, bufferView: view })
    const output = b.accessor({ type: 'VEC4', count: 2 })
    b.json.animations = [
      {
        channels: [{ sampler: 0, target: { node: 0, path: 'rotation' } }],
        samplers: [{ input, output }],
      },
    ]
    const { measured, held } = await measure(b)
    expect(measured.maxLoaderArrayBytes).toBeGreaterThanOrEqual(held)
  })

  test('a sparse animation input and a sparse attribute are materialised dense', async () => {
    const b = new GlbBuilder()
    const sparse = (type: string, count: number) =>
      b.accessor({
        type,
        count,
        bufferView: null,
        sparse: {
          count: 1,
          indices: { bufferView: b.zeroView(4), componentType: U16 },
          values: { bufferView: b.zeroView(type === 'VEC3' ? 12 : 4) },
        },
      })
    b.node({ mesh: b.mesh([{ attributes: { POSITION: sparse('VEC3', 3000) } }]) })
    const input = sparse('SCALAR', 500)
    const output = b.accessor({ type: 'VEC3', count: 500 })
    b.json.animations = [
      {
        channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
        samplers: [{ input, output }],
      },
    ]
    const { measured, held } = await measure(b)
    expect(held).toBeGreaterThanOrEqual(3000 * 12 + 500 * 4)
    expect(measured.maxLoaderArrayBytes).toBeGreaterThanOrEqual(held)
  })

  test('a sparse accessor in an interleaved view is copied over its whole slice', async () => {
    const b = new GlbBuilder()
    const view = b.zeroView(2 * 32 + 12, { byteStride: 32 })
    const position = b.accessor({
      type: 'VEC3',
      count: 3,
      bufferView: view,
      sparse: {
        count: 1,
        indices: { bufferView: b.zeroView(4), componentType: U16 },
        values: { bufferView: b.zeroView(12) },
      },
    })
    b.data(new Uint8Array(32)) // room for the loader's whole last stride
    b.json.bufferViews[view].byteLength = 3 * 32
    b.node({ mesh: b.mesh([{ attributes: { POSITION: position } }]) })
    const { measured, held } = await measure(b)
    expect(measured.maxLoaderArrayBytes).toBeGreaterThanOrEqual(held)
  })

  test('a skin is held as one Matrix4 and one bone-matrix row per joint, repeats included', async () => {
    const b = new GlbBuilder()
    const joint = b.node()
    const mesh = b.mesh([
      {
        attributes: {
          POSITION: b.accessor({ type: 'VEC3', count: 3 }),
          JOINTS_0: b.accessor({ type: 'VEC4', componentType: U16, count: 3 }),
          WEIGHTS_0: b.accessor({ type: 'VEC4', componentType: F32, count: 3 }),
        },
      },
    ])
    b.node({ mesh, skin: 0 })
    b.json.skins = [{ joints: Array.from({ length: 1000 }, () => joint) }]
    const { measured, held, gltf } = await measure(b)
    let bones = 0
    gltf.scene.traverse((o) => {
      bones = Math.max(bones, (o as { skeleton?: Skeleton }).skeleton?.boneInverses.length ?? 0)
    })
    expect(bones).toBe(1000)
    expect(held).toBeGreaterThan(1000 * (16 * 8 + 16 * 4))
    expect(measured.maxLoaderArrayBytes).toBeGreaterThanOrEqual(held)
  })

  test('every scene is held, each root once', async () => {
    const b = GlbBuilder.triangle()
    Object.assign(b.json.accessors[0], { min: [0, 0, 0], max: [0, 0, 0] })
    b.node({ mesh: 0 })
    b.json.scenes = [{ nodes: [0] }, { nodes: [1] }]
    b.json.scene = 0
    const bytes = b.build()
    const inspection = inspectEmbeddedGlb(bytes)
    expect(inspection.issues).toEqual([])
    const gltf = await load(bytes)
    expect(gltf.scenes.length).toBe(2)
    expect(inspection.measured!.maxLoaderArrayBytes).toBeGreaterThanOrEqual(heldBytes(gltf))
  })

  test('a weights channel makes one track per morph-bearing primitive, within the count', async () => {
    const b = new GlbBuilder()
    const primitive = () => ({
      attributes: { POSITION: b.accessor({ type: 'VEC3', count: 3 }) },
      targets: [{ POSITION: b.accessor({ type: 'VEC3', count: 3 }) }],
    })
    b.json.meshes.push({ primitives: [primitive(), primitive(), primitive()], weights: [0] })
    b.node({ mesh: 0 })
    const input = b.accessor({ type: 'SCALAR', count: 2 })
    const output = b.accessor({ type: 'SCALAR', count: 2 })
    b.json.animations = [
      {
        channels: Array.from({ length: 4 }, () => ({
          sampler: 0,
          target: { node: 0, path: 'weights' },
        })),
        samplers: [{ input, output }],
      },
    ]
    const { measured, gltf } = await measure(b)
    const tracks = gltf.animations[0]!.tracks.length
    expect(tracks).toBe(4 * 3)
    expect(measured.maxAnimationChannels).toBeGreaterThanOrEqual(tracks)
  })

  test('each extra node using a mesh gets its own deep copy of the extras', async () => {
    const b = GlbBuilder.triangle()
    b.json.meshes[0].extras = { list: Array.from({ length: 100 }, (_, i) => i) }
    b.node({ mesh: 0 })
    b.node({ mesh: 0 })
    const { gltf } = await measure(b)
    const copies = new Set<unknown>()
    gltf.scene.traverse((o) => {
      if ((o as { isMesh?: boolean }).isMesh) copies.add(o.userData.list)
    })
    // What MAX_CLONED_JSON_BYTES bounds: three meshes, three separate copies of the list.
    expect(copies.size).toBe(3)
  })

  test('small accessors over a large view cost the whole view, once per view', async () => {
    const b = new GlbBuilder()
    const region = b.data(new Uint8Array(32 * 1024))
    const attributes: Record<string, number> = { POSITION: b.accessor({ type: 'VEC3', count: 3 }) }
    for (let i = 0; i < 64; i++)
      attributes[`_A${i}`] = b.accessor({
        type: 'SCALAR',
        count: 1,
        bufferView: b.view(region, 32 * 1024),
      })
    b.node({ mesh: b.mesh([{ attributes }]) })
    const { measured, held } = await measure(b)
    // 64 views of 32 KiB, copied one by one, for 256 declared bytes.
    expect(measured.maxDecodedAccessorBytes).toBe(36 + 64 * 4)
    expect(held).toBeGreaterThanOrEqual(64 * 32 * 1024)
    expect(measured.maxLoaderArrayBytes).toBeGreaterThanOrEqual(held)
  })
})

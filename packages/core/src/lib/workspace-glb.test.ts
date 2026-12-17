import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DESKTOP_DELIVERY_BUDGET, type OutputBudget } from '../import-contract/budgets'
import { GlbBuilder, jpegHeader, pngHeader, U16, U32, webpHeader } from './glb-fixture.test-helpers'
import {
  ADMISSION_BUDGET,
  type GlbIssueCode,
  inspectEmbeddedGlb,
  isEmbeddedItemGlb,
  MAX_ITEM_BYTES,
} from './workspace-glb'

const codes = (bytes: Uint8Array, budget?: OutputBudget) =>
  inspectEmbeddedGlb(bytes, budget).issues.map((i) => i.code)
const accepted = (b: GlbBuilder | Uint8Array) => {
  const result = inspectEmbeddedGlb(b instanceof GlbBuilder ? b.build() : b)
  expect(result.issues).toEqual([])
  expect(result.ok).toBe(true)
  return result
}
const refused = (b: GlbBuilder | Uint8Array, code: GlbIssueCode, budget?: OutputBudget) => {
  const found = codes(b instanceof GlbBuilder ? b.build() : b, budget)
  expect(found).toContain(code)
}

describe('the admission budget', () => {
  test('keeps the production byte limit and uses the contract desktop ceilings', () => {
    expect(ADMISSION_BUDGET.maxBytes).toBe(MAX_ITEM_BYTES)
    expect(MAX_ITEM_BYTES).toBe(16 * 1024 * 1024)
    expect(ADMISSION_BUDGET).toEqual(DESKTOP_DELIVERY_BUDGET)
  })
})

describe('what is accepted', () => {
  test('one triangle', () => {
    const r = accepted(GlbBuilder.triangle())
    expect(r.measured).toMatchObject({
      maxTriangles: 1,
      maxNodes: 1,
      maxPrimitives: 1,
      maxMaterials: 0,
    })
  })

  test('an indexed mesh with a required KHR_mesh_quantization', () => {
    const b = new GlbBuilder()
    const position = b.accessor({ type: 'VEC3', componentType: 5122, count: 4 })
    const indices = b.accessor({ type: 'SCALAR', componentType: U16, count: 6 })
    b.node({ mesh: b.mesh([{ attributes: { POSITION: position }, indices }]) })
    b.json.extensionsUsed = ['KHR_mesh_quantization']
    b.json.extensionsRequired = ['KHR_mesh_quantization']
    expect(accepted(b).measured?.maxTriangles).toBe(2)
  })

  test('an extension that is used but not required', () => {
    const b = GlbBuilder.triangle()
    b.json.extensionsUsed = ['KHR_materials_unlit', 'KHR_texture_transform']
    accepted(b)
  })

  test('a mesh shared by two nodes', () => {
    const b = GlbBuilder.triangle()
    b.node({ mesh: 0 })
    accepted(b)
  })
})

describe('the container and the byte limit', () => {
  test('exactly 16 MiB passes and 4 bytes more does not', () => {
    const at = GlbBuilder.triangle().build({ totalBytes: MAX_ITEM_BYTES })
    expect(at.byteLength).toBe(MAX_ITEM_BYTES)
    accepted(at)
    const above = GlbBuilder.triangle().build({ totalBytes: MAX_ITEM_BYTES + 4 })
    refused(above, 'too_large')
    accepted(GlbBuilder.triangle().build({ totalBytes: MAX_ITEM_BYTES - 4 }))
  })

  test('smaller than a container, truncated, bad magic, a wrong declared length', () => {
    refused(new Uint8Array(20), 'too_small')
    const good = GlbBuilder.triangle().build()
    refused(good.slice(0, good.length - 8), 'bad_container')
    const magic = good.slice()
    magic[0] = 0
    refused(magic, 'bad_container')
    const length = good.slice()
    new DataView(length.buffer).setUint32(8, good.length + 4, true)
    refused(length, 'bad_container')
  })

  test('JSON that does not parse', () => {
    const good = GlbBuilder.triangle().build()
    const broken = good.slice()
    broken.set(new TextEncoder().encode('not json'), 20)
    refused(broken, 'bad_json')
  })

  test('external resources: a buffer or an image with a uri', () => {
    const buffer = GlbBuilder.triangle()
    buffer.json.buffers[0].uri = 'model.bin'
    refused(buffer, 'schema')
    const image = GlbBuilder.triangle()
    image.image(pngHeader(4, 4), 'image/png')
    image.json.images[0].uri = 'https://example.invalid/a.png'
    refused(image, 'schema')
  })

  test('more than one buffer', () => {
    const b = GlbBuilder.triangle()
    b.json.buffers.push({ byteLength: 8 })
    refused(b, 'schema')
  })
})

describe('accessors must lie inside their views', () => {
  test('an accessor larger than its view', () => {
    const b = new GlbBuilder()
    const view = b.zeroView(24)
    const position = b.accessor({ type: 'VEC3', count: 100, bufferView: view })
    b.node({ mesh: b.mesh([{ attributes: { POSITION: position } }]) })
    refused(b, 'accessor')
  })

  test('an accessor with a byteOffset that pushes it past the view', () => {
    const b = new GlbBuilder()
    const view = b.zeroView(36)
    const position = b.accessor({ type: 'VEC3', count: 3, bufferView: view, byteOffset: 12 })
    b.node({ mesh: b.mesh([{ attributes: { POSITION: position } }]) })
    refused(b, 'accessor')
  })

  test('a view stride that is narrower than the element', () => {
    const b = new GlbBuilder()
    const view = b.zeroView(64, { byteStride: 8 })
    const position = b.accessor({ type: 'VEC3', count: 3, bufferView: view })
    b.node({ mesh: b.mesh([{ attributes: { POSITION: position } }]) })
    refused(b, 'accessor')
  })

  test('an accessor pointing at a missing view', () => {
    const b = GlbBuilder.triangle()
    b.json.accessors[0].bufferView = 99
    refused(b, 'accessor')
  })

  test('an accessor that is not aligned to its component size', () => {
    const b = new GlbBuilder()
    const view = b.zeroView(64)
    const position = b.accessor({ type: 'VEC3', count: 3, bufferView: view, byteOffset: 2 })
    b.node({ mesh: b.mesh([{ attributes: { POSITION: position } }]) })
    refused(b, 'accessor')
  })

  test('an interleaved accessor needs whole strides, as three maps them', () => {
    // glTF 2.0 allows the last element unpadded ((count - 1) strides plus one element), but three's
    // loader maps count × byteStride bytes and throws a RangeError on such a view.
    const b = new GlbBuilder()
    const view = b.zeroView(3 * 32, { byteStride: 32 })
    const position = b.accessor({ type: 'VEC3', count: 3, bufferView: view })
    b.node({ mesh: b.mesh([{ attributes: { POSITION: position } }]) })
    accepted(b)
    b.json.bufferViews[view].byteLength = 2 * 32 + 12
    refused(b, 'accessor')
  })

  test('a view outside the buffer, and a count above the loader bound', () => {
    const b = GlbBuilder.triangle()
    b.json.bufferViews[0].byteLength = 1_000_000
    refused(b, 'buffer_view')
    const c = new GlbBuilder()
    const position = c.accessor({ type: 'VEC3', count: 4_000_001, bufferView: null })
    c.node({ mesh: c.mesh([{ attributes: { POSITION: position } }]) })
    refused(c, 'schema')
  })

  test('sparse accessors: indices and values must lie inside their views', () => {
    const b = new GlbBuilder()
    const indices = b.zeroView(4)
    const values = b.zeroView(12)
    const position = b.accessor({
      type: 'VEC3',
      count: 10,
      bufferView: null,
      sparse: {
        count: 1,
        indices: { bufferView: indices, componentType: U16 },
        values: { bufferView: values },
      },
    })
    b.node({ mesh: b.mesh([{ attributes: { POSITION: position } }]) })
    accepted(b)
    b.json.accessors[position].sparse.count = 2
    refused(b, 'accessor')
  })
})

describe('references and the node graph', () => {
  test('a primitive that uses an accessor that does not exist', () => {
    const b = GlbBuilder.triangle()
    b.json.meshes[0].primitives[0].attributes.POSITION = 9
    refused(b, 'reference')
  })

  test('a node with a mesh that does not exist, or no mesh at all', () => {
    const b = GlbBuilder.triangle()
    b.node({ mesh: 7 })
    refused(b, 'reference')
    const none = GlbBuilder.triangle()
    delete none.json.nodes[0].mesh
    refused(none, 'reference')
  })

  test('a cycle, a node with two parents, a node that is its own child, a missing child', () => {
    const cycle = GlbBuilder.triangle()
    const a = cycle.node({ children: [2] })
    cycle.node({ children: [a] })
    refused(cycle, 'node_graph')

    const twoParents = GlbBuilder.triangle()
    twoParents.node({ children: [0] })
    twoParents.node({ children: [0] })
    refused(twoParents, 'node_graph')

    const self = GlbBuilder.triangle()
    self.json.nodes[0].children = [0]
    refused(self, 'node_graph')

    const missing = GlbBuilder.triangle()
    missing.json.nodes[0].children = [5]
    refused(missing, 'node_graph')
  })

  test('a deep tree is a forest', () => {
    const b = GlbBuilder.triangle()
    for (let i = 1; i < 500; i++) b.node({ children: i < 499 ? [i + 1] : [] })
    b.json.nodes[0].children = [1]
    accepted(b)
  })
})

describe('extensions', () => {
  test('an unknown required extension', () => {
    const b = GlbBuilder.triangle()
    b.json.extensionsRequired = ['KHR_materials_variants']
    refused(b, 'extension_required_unsupported')
  })

  test('Draco is refused wherever it appears, whether or not it is required', () => {
    const used = GlbBuilder.triangle()
    used.json.extensionsUsed = ['KHR_draco_mesh_compression']
    refused(used, 'draco_not_supported')

    const required = GlbBuilder.triangle()
    required.json.extensionsRequired = ['KHR_draco_mesh_compression']
    expect(codes(required.build())).toEqual(['draco_not_supported'])

    const onPrimitive = GlbBuilder.triangle()
    onPrimitive.json.meshes[0].primitives[0].extensions = {
      KHR_draco_mesh_compression: { bufferView: 0, attributes: {} },
    }
    refused(onPrimitive, 'draco_not_supported')
  })

  test('meshopt and KTX2 are refused wherever they appear', () => {
    const meshopt = GlbBuilder.triangle()
    meshopt.json.bufferViews[0].extensions = {
      EXT_meshopt_compression: { buffer: 0, byteLength: 1, count: 1, byteStride: 4 },
    }
    refused(meshopt, 'meshopt_not_supported')

    const ktx = GlbBuilder.triangle()
    ktx.json.textures = [{ extensions: { KHR_texture_basisu: { source: 0 } } }]
    refused(ktx, 'ktx2_not_supported')

    const listed = GlbBuilder.triangle()
    listed.json.extensionsUsed = ['KHR_texture_basisu', 'EXT_meshopt_compression']
    expect(codes(listed.build()).sort()).toEqual(['ktx2_not_supported', 'meshopt_not_supported'])
  })
})

describe('textures are measured from their headers, never decoded', () => {
  test('a 16,384 x 16,384 texture in a file of about a kilobyte', () => {
    const b = GlbBuilder.triangle()
    b.image(pngHeader(16384, 16384, 600), 'image/png')
    const bytes = b.build()
    expect(bytes.byteLength).toBeLessThan(2000)
    const r = inspectEmbeddedGlb(bytes)
    expect(r.ok).toBe(false)
    expect(r.issues.map((i) => i.detail).join(' ')).toContain('maxImageSidePx: 16384 > 2048')
    expect(r.measured?.maxTotalImagePixels).toBe(16384 * 16384)
    expect(r.measured?.maxDecodedTextureBytes).toBe(Math.ceil((16384 * 16384 * 16) / 3))
  })

  test('sizes read from PNG, JPEG and the three WebP encodings', () => {
    const sizes = (image: Uint8Array, mime: string) => {
      const b = GlbBuilder.triangle()
      b.image(image, mime)
      return accepted(b).measured
    }
    expect(sizes(pngHeader(300, 200), 'image/png')?.maxTotalImagePixels).toBe(60_000)
    expect(sizes(jpegHeader(640, 480), 'image/jpeg')?.maxTotalImagePixels).toBe(307_200)
    for (const kind of ['VP8X', 'VP8L', 'VP8 '] as const)
      expect(sizes(webpHeader(kind, 512, 256), 'image/webp')?.maxTotalImagePixels).toBe(131_072)
  })

  test('the texture ceilings: each side, total pixels, and decoded bytes', () => {
    const build = (w: number, h: number, count = 1) => {
      const b = GlbBuilder.triangle()
      for (let i = 0; i < count; i++) b.image(pngHeader(w, h), 'image/png')
      return b.build()
    }
    expect(codes(build(2049, 16))).toContain('budget_exceeded')
    accepted(build(2048, 2048))
    // Four 2048 x 2048 images are 16,777,216 pixels (at the ceiling); a fifth is over it.
    accepted(build(2048, 2048, 4))
    expect(codes(build(2048, 2048, 5)).join()).toContain('budget_exceeded')
  })

  test('an unreadable header, a header that is not the declared type, and a missing view', () => {
    const empty = GlbBuilder.triangle()
    empty.image(new Uint8Array(40), 'image/png')
    refused(empty, 'image_header')
    const wrong = GlbBuilder.triangle()
    wrong.image(jpegHeader(8, 8), 'image/png')
    refused(wrong, 'image_header')
    const missing = GlbBuilder.triangle()
    missing.image(pngHeader(8, 8), 'image/png')
    missing.json.images[0].bufferView = 50
    refused(missing, 'image_header')
  })
})

describe('decoded accessor bytes come from every accessor the file uses (contract 5.2.1)', () => {
  const measure = (b: GlbBuilder) =>
    inspectEmbeddedGlb(b.build(), { ...ADMISSION_BUDGET, maxDecodedAccessorBytes: 2 ** 40 })
      .measured?.maxDecodedAccessorBytes

  test('a plain mesh is the sum of its attributes and indices at their stored width', () => {
    const b = new GlbBuilder()
    b.node({
      mesh: b.mesh([
        {
          attributes: {
            POSITION: b.accessor({ type: 'VEC3', count: 1000 }),
            NORMAL: b.accessor({ type: 'VEC3', count: 1000 }),
            TEXCOORD_0: b.accessor({ type: 'VEC2', count: 1000 }),
          },
          indices: b.accessor({ type: 'SCALAR', componentType: U32, count: 3000 }),
        },
      ]),
    })
    expect(measure(b)).toBe(1000 * (12 + 12 + 8) + 3000 * 4)
  })

  test('extra attributes: tangents, a second UV set, vertex colours and a custom attribute', () => {
    const b = new GlbBuilder()
    b.node({
      mesh: b.mesh([
        {
          attributes: {
            POSITION: b.accessor({ type: 'VEC3', count: 100 }),
            TANGENT: b.accessor({ type: 'VEC4', count: 100 }),
            TEXCOORD_1: b.accessor({ type: 'VEC2', count: 100 }),
            COLOR_0: b.accessor({ type: 'VEC4', componentType: 5121, count: 100 }),
            _BATCHID: b.accessor({ type: 'SCALAR', componentType: U16, count: 100 }),
          },
        },
      ]),
    })
    expect(measure(b)).toBe(100 * (12 + 16 + 8 + 4 + 2))
  })

  test('skinning: joints, weights and the inverse bind matrices', () => {
    const b = new GlbBuilder()
    const skin = b.accessor({ type: 'MAT4', count: 30 })
    b.json.skins = [{ joints: [0], inverseBindMatrices: skin }]
    b.node({
      skin: 0,
      mesh: b.mesh([
        {
          attributes: {
            POSITION: b.accessor({ type: 'VEC3', count: 500 }),
            JOINTS_0: b.accessor({ type: 'VEC4', componentType: U16, count: 500 }),
            WEIGHTS_0: b.accessor({ type: 'VEC4', count: 500 }),
          },
        },
      ]),
    })
    expect(measure(b)).toBe(500 * (12 + 8 + 16) + 30 * 64)
  })

  test('morph targets are counted per target, per attribute', () => {
    const b = new GlbBuilder()
    const target = () => ({
      POSITION: b.accessor({ type: 'VEC3', count: 200 }),
      NORMAL: b.accessor({ type: 'VEC3', count: 200 }),
    })
    b.node({
      mesh: b.mesh([
        {
          attributes: { POSITION: b.accessor({ type: 'VEC3', count: 200 }) },
          targets: [target(), target(), target()],
        },
      ]),
    })
    expect(measure(b)).toBe(200 * 12 + 3 * 200 * 24)
  })

  test('animation samplers are counted', () => {
    const b = GlbBuilder.triangle()
    const input = b.accessor({ type: 'SCALAR', count: 60 })
    const output = b.accessor({ type: 'VEC3', count: 60 })
    b.json.animations = [
      {
        channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
        samplers: [{ input, output }],
      },
    ]
    expect(measure(b)).toBe(3 * 12 + 60 * 4 + 60 * 12)
  })

  test('a sparse accessor counts dense, and a shared accessor counts once', () => {
    const b = new GlbBuilder()
    const indices = b.zeroView(4)
    const values = b.zeroView(12)
    const sparse = b.accessor({
      type: 'VEC3',
      count: 1000,
      bufferView: null,
      sparse: {
        count: 1,
        indices: { bufferView: indices, componentType: U16 },
        values: { bufferView: values },
      },
    })
    const mesh = b.mesh([
      { attributes: { POSITION: sparse } },
      { attributes: { POSITION: sparse } },
    ])
    b.node({ mesh })
    expect(measure(b)).toBe(1000 * 12)
  })

  test('an accessor nothing refers to is not decoded', () => {
    const b = GlbBuilder.triangle()
    b.accessor({ type: 'VEC3', count: 1_000_000 })
    expect(measure(b)).toBe(36)
  })

  test('a file with no bytes behind its accessors cannot hide morph targets from the budget', () => {
    // 100,000 vertices and 64 morph targets, none of them stored (zero-filled accessors): about
    // 3 KB of file, 80 MB of arrays once loaded. The earlier per-vertex estimate saw 3.2 MB.
    const b = new GlbBuilder()
    b.zeroView(4)
    const n = 100_000
    const targets = Array.from({ length: 64 }, () => ({
      POSITION: b.accessor({ type: 'VEC3', count: n, bufferView: null }),
    }))
    b.node({
      mesh: b.mesh([
        {
          attributes: { POSITION: b.accessor({ type: 'VEC3', count: n, bufferView: null }) },
          targets,
        },
      ]),
    })
    const bytes = b.build()
    expect(bytes.byteLength).toBeLessThan(20_000)
    const r = inspectEmbeddedGlb(bytes)
    expect(r.measured?.maxDecodedAccessorBytes).toBe(65 * n * 12)
    expect(r.ok).toBe(false)
    expect(r.issues.map((i) => i.detail).join(' ')).toContain(
      'maxDecodedAccessorBytes: 78000000 > 67108864',
    )
    expect(n * 32 + 0).toBeLessThan(ADMISSION_BUDGET.maxDecodedAccessorBytes)
  })
})

describe('the other ceilings', () => {
  const tight = (over: Partial<OutputBudget>): OutputBudget => ({ ...ADMISSION_BUDGET, ...over })

  test('triangles by primitive mode and by index or vertex count', () => {
    const count = (mode: number, indexed: boolean) => {
      const b = new GlbBuilder()
      const attributes = { POSITION: b.accessor({ type: 'VEC3', count: 10 }) }
      const indices = indexed
        ? b.accessor({ type: 'SCALAR', componentType: U16, count: 30 })
        : undefined
      b.node({
        mesh: b.mesh([{ attributes, mode, ...(indices === undefined ? {} : { indices }) }]),
      })
      return inspectEmbeddedGlb(b.build()).measured?.maxTriangles
    }
    expect(count(4, false)).toBe(3)
    expect(count(4, true)).toBe(10)
    expect(count(5, false)).toBe(8)
    expect(count(6, true)).toBe(28)
    expect(count(1, true)).toBe(0)
  })

  test('triangles, nodes, primitives and materials', () => {
    const b = GlbBuilder.triangle()
    b.node({ mesh: 0 })
    b.json.materials = [{}, {}, {}]
    refused(b, 'budget_exceeded', tight({ maxNodes: 1 }))
    refused(b, 'budget_exceeded', tight({ maxMaterials: 2 }))
    refused(b, 'budget_exceeded', tight({ maxTriangles: 0 }))
    refused(b, 'budget_exceeded', tight({ maxPrimitives: 0 }))
    accepted(b)
  })

  test('200,000 nodes in a file well under the byte limit', () => {
    const b = GlbBuilder.triangle()
    for (let i = 1; i < 200_000; i++) b.node()
    const bytes = b.build()
    expect(bytes.byteLength).toBeLessThan(MAX_ITEM_BYTES)
    const r = inspectEmbeddedGlb(bytes)
    expect(r.ok).toBe(false)
    expect(r.issues.map((i) => i.detail).join(' ')).toContain('maxNodes: 200000 > 5000')
  })

  test('the wrapper keeps its old boolean signature', () => {
    expect(isEmbeddedItemGlb(GlbBuilder.triangle().build())).toBe(true)
    expect(isEmbeddedItemGlb(new Uint8Array(40))).toBe(false)
  })

  test('issues are capped so a hostile file cannot make the report large', () => {
    const b = GlbBuilder.triangle()
    for (let i = 0; i < 200; i++) b.node({ mesh: 99 })
    expect(inspectEmbeddedGlb(b.build()).issues.length).toBe(20)
  })
})

describe('the loader allocation gate (contract 5.2.1)', () => {
  const tight = (over: Partial<OutputBudget>): OutputBudget => ({ ...ADMISSION_BUDGET, ...over })
  const animated = (channels: number, output: Record<string, unknown> = {}) => {
    const b = GlbBuilder.triangle()
    const input = b.accessor({ type: 'SCALAR', count: 2 })
    const out = b.accessor({ type: 'VEC4', componentType: 5121, count: 2, ...output })
    b.json.accessors[out].normalized = true
    b.json.animations = [
      {
        channels: Array.from({ length: channels }, () => ({
          sampler: 0,
          target: { node: 0, path: 'rotation' },
        })),
        samplers: [{ input, output: out }],
      },
    ]
    return b
  }

  test('each channel of a normalized output adds its Float32Array, shared accessor or not', () => {
    const one = inspectEmbeddedGlb(animated(1).build()).measured!
    const many = inspectEmbeddedGlb(animated(10).build()).measured!
    expect(many.maxDecodedAccessorBytes).toBe(one.maxDecodedAccessorBytes)
    expect(many.maxLoaderArrayBytes - one.maxLoaderArrayBytes).toBe(9 * 2 * 4 * 4)
  })

  test('the loader ceiling is inclusive', () => {
    const b = animated(3)
    const at = inspectEmbeddedGlb(b.build()).measured!.maxLoaderArrayBytes
    expect(codes(b.build(), tight({ maxLoaderArrayBytes: at }))).toEqual([])
    expect(codes(b.build(), tight({ maxLoaderArrayBytes: at - 1 }))).toEqual(['budget_exceeded'])
  })

  test('the channel ceiling is inclusive and counts every animation', () => {
    const b = animated(4)
    b.json.animations.push(structuredClone(b.json.animations[0]))
    expect(inspectEmbeddedGlb(b.build()).measured?.maxAnimationChannels).toBe(8)
    expect(codes(b.build(), tight({ maxAnimationChannels: 8 }))).toEqual([])
    expect(codes(b.build(), tight({ maxAnimationChannels: 7 }))).toEqual(['budget_exceeded'])
    expect(ADMISSION_BUDGET.maxAnimationChannels).toBe(2 * ADMISSION_BUDGET.maxNodes)
  })

  test('huge totals stay exact integers and are refused, never wrapped', () => {
    // One zero-filled 4 M-element normalized output, shared by 10,001 channels: about 640 GB.
    const b = animated(10_001, { count: 4_000_000, bufferView: null })
    const bytes = b.build()
    expect(bytes.byteLength).toBeLessThan(MAX_ITEM_BYTES)
    const r = inspectEmbeddedGlb(bytes)
    const loader = r.measured!.maxLoaderArrayBytes
    expect(Number.isSafeInteger(loader)).toBe(true)
    expect(loader).toBeGreaterThan(10_001 * 4_000_000 * 16)
    const detail = r.issues.map((i) => i.detail).join(' ')
    expect(detail).toContain('maxAnimationChannels: 10001 > 10000')
    expect(detail).toContain(`maxLoaderArrayBytes: ${loader} > ${64 * 1024 * 1024}`)
  })

  test('small accessors over one large view are refused for the copies the loader makes', () => {
    // 2,000 one-element accessors, each in its own view over the same 1 MiB: 1 MiB on disk,
    // 8 kB declared, about 2 GB once three copies every view.
    const b = new GlbBuilder()
    const region = b.data(new Uint8Array(1024 * 1024))
    const attributes: Record<string, number> = { POSITION: b.accessor({ type: 'VEC3', count: 3 }) }
    for (let i = 0; i < 2000; i++)
      attributes[`_A${i}`] = b.accessor({
        type: 'SCALAR',
        count: 1,
        bufferView: b.view(region, 1024 * 1024),
      })
    b.node({ mesh: b.mesh([{ attributes }]) })
    const bytes = b.build()
    expect(bytes.byteLength).toBeLessThan(2 * 1024 * 1024)
    const r = inspectEmbeddedGlb(bytes)
    expect(r.measured!.maxDecodedAccessorBytes).toBeLessThan(10_000)
    expect(r.measured!.maxLoaderArrayBytes).toBeGreaterThan(2000 * 1024 * 1024)
    expect(r.issues.map((i) => i.code)).toEqual(['budget_exceeded'])
  })

  test('animation and skin references and types follow glTF 2.0', () => {
    const intInput = animated(1)
    intInput.json.accessors[intInput.json.animations[0].samplers[0].input].componentType = U16
    refused(intInput, 'accessor')
    const rawOutput = animated(1)
    rawOutput.json.accessors[rawOutput.json.animations[0].samplers[0].output].normalized = false
    refused(rawOutput, 'accessor')
    const badSampler = animated(1)
    badSampler.json.animations[0].channels[0].sampler = 5
    refused(badSampler, 'reference')
    const badNode = animated(1)
    badNode.json.animations[0].channels[0].target.node = 9
    refused(badNode, 'reference')
    const noChannels = animated(1)
    delete noChannels.json.animations[0].channels
    refused(noChannels, 'schema')
    const badJoint = GlbBuilder.triangle()
    badJoint.json.skins = [{ joints: [7] }]
    refused(badJoint, 'reference')
  })
})

describe('what the schema cannot see (review of PR #37)', () => {
  test('a __proto__ key anywhere, which zod drops and the loader keeps', () => {
    const b = GlbBuilder.triangle()
    const hidden = b.accessor({ type: 'MAT4', count: 1, bufferView: null })
    Object.defineProperty(b.json.meshes[0].primitives[0].attributes, '__proto__', {
      value: hidden,
      enumerable: true,
    })
    expect(new TextDecoder().decode(b.build())).toContain('"__proto__"')
    refused(b, 'schema')
  })

  test('instancing on a node, listed in extensionsUsed or not', () => {
    const b = GlbBuilder.triangle()
    b.json.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: {} } }
    refused(b, 'extension_unsupported')
  })

  test('the KHR name of meshopt compression', () => {
    const b = GlbBuilder.triangle()
    b.json.bufferViews[0].extensions = { KHR_meshopt_compression: {} }
    refused(b, 'meshopt_not_supported')
  })

  test('glTF 1.0 animation parameters, which the loader resolves accessors through', () => {
    const b = GlbBuilder.triangle()
    const input = b.accessor({ type: 'SCALAR', count: 2 })
    const output = b.accessor({ type: 'VEC3', count: 2 })
    b.json.animations = [
      {
        channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
        samplers: [{ input, output }],
        parameters: { [input]: output },
      },
    ]
    refused(b, 'schema')
  })

  test('the checker answers, without throwing, for a million invalid entries', () => {
    const b = GlbBuilder.triangle()
    b.json.nodes[0].children = new Array(1_000_000).fill(-1)
    expect(codes(b.build())).toEqual(['schema'])
  })
})

describe('scenes and instances, as the loader builds them (review of PR #37)', () => {
  const twoRoots = () => {
    const b = GlbBuilder.triangle()
    b.node({ mesh: 0 })
    return b
  }

  test('each node is a scene root at most once, and only without a parent', () => {
    const fine = twoRoots()
    fine.json.scenes = [{ nodes: [0] }, { nodes: [1] }]
    fine.json.scene = 1
    accepted(fine)
    const twice = twoRoots()
    twice.json.scenes = [{ nodes: [0, 0] }]
    refused(twice, 'node_graph')
    const across = twoRoots()
    across.json.scenes = [{ nodes: [0] }, { nodes: [0] }]
    refused(across, 'node_graph')
    const child = twoRoots()
    child.json.nodes[0].children = [1]
    child.json.scenes = [{ nodes: [0, 1] }]
    refused(child, 'node_graph')
    const missing = twoRoots()
    missing.json.scenes = [{ nodes: [7] }]
    refused(missing, 'reference')
    const noDefault = twoRoots()
    noDefault.json.scenes = [{ nodes: [0] }]
    noDefault.json.scene = 1
    refused(noDefault, 'reference')
  })

  test('scenes count as nodes', () => {
    const b = GlbBuilder.triangle()
    b.json.scenes = [{ nodes: [0] }, {}, {}]
    expect(inspectEmbeddedGlb(b.build()).measured?.maxNodes).toBe(4)
  })

  test('primitives and triangles are counted per node that uses the mesh', () => {
    const b = GlbBuilder.triangle()
    for (let i = 0; i < 4; i++) b.node({ mesh: 0 })
    const m = inspectEmbeddedGlb(b.build()).measured!
    expect(m.maxPrimitives).toBe(5)
    expect(m.maxTriangles).toBe(5)
  })

  test('a primitive material that does not exist', () => {
    const b = GlbBuilder.triangle()
    b.json.meshes[0].primitives[0].material = 0
    refused(b, 'reference')
    b.json.materials = [{}]
    accepted(b)
  })

  test('sparse indices and values aligned to their component size', () => {
    const b = new GlbBuilder()
    const indices = b.zeroView(8)
    const values = b.zeroView(12)
    const position = b.accessor({
      type: 'VEC3',
      count: 3,
      bufferView: null,
      sparse: {
        count: 1,
        indices: { bufferView: indices, byteOffset: 1, componentType: U16 },
        values: { bufferView: values },
      },
    })
    b.node({ mesh: b.mesh([{ attributes: { POSITION: position } }]) })
    refused(b, 'accessor')
    b.json.accessors[position].sparse.indices.byteOffset = 2
    accepted(b)
  })
})

describe('JSON the loader builds objects from (second review of PR #37)', () => {
  test('the JSON chunk is bounded', () => {
    const b = GlbBuilder.triangle()
    b.json.extras = { pad: 'x'.repeat(4 * 1024 * 1024) }
    expect(codes(b.build())).toEqual(['json_budget'])
  })

  test('a mesh used by several nodes costs its JSON once more per extra node', () => {
    // 3,000 morph targets sharing one accessor: about 45 kB of definition, and every instance
    // builds its own influences and dictionary.
    const shared = (nodes: number) => {
      const b = GlbBuilder.triangle()
      const target = b.accessor({ type: 'VEC3', count: 3 })
      b.json.meshes[0].primitives[0].targets = Array.from({ length: 3000 }, () => ({
        POSITION: target,
      }))
      for (let i = 1; i < nodes; i++) b.node({ mesh: 0 })
      return b
    }
    accepted(shared(2))
    expect(codes(shared(100).build())).toEqual(['json_budget'])
  })

  test('cameras are built whether used or not, and count as nodes', () => {
    const b = GlbBuilder.triangle()
    const camera = { type: 'perspective', perspective: { yfov: 1, znear: 0.1 } }
    b.json.cameras = [camera, camera, camera]
    expect(inspectEmbeddedGlb(b.build()).measured?.maxNodes).toBe(4)
  })

  test('payloads the loader copies per object are bounded, on every kind it copies from', () => {
    const big = { pad: 'x'.repeat(1100) }
    const cases: [string, (b: GlbBuilder) => void][] = [
      ['mesh extras', (b) => (b.json.meshes[0].extras = big)],
      [
        'primitive extension',
        (b) => (b.json.meshes[0].primitives[0].extensions = { VENDOR_x: big }),
      ],
      ['material extras', (b) => (b.json.materials = [{ extras: big }])],
      ['image extras', (b) => (b.json.images = [{ ...b.json.images?.[0], extras: big }])],
      [
        'camera extras',
        (b) =>
          (b.json.cameras = [
            { type: 'perspective', perspective: { yfov: 1, znear: 0.1 }, extras: big },
          ]),
      ],
      [
        'light extras',
        (b) =>
          (b.json.extensions = {
            KHR_lights_punctual: { lights: [{ type: 'point', extras: big }] },
          }),
      ],
    ]
    for (const [what, apply] of cases) {
      const b = GlbBuilder.triangle()
      if (what === 'image extras') b.image(pngHeader(8, 8), 'image/png')
      apply(b)
      expect({ what, found: codes(b.build()) }).toEqual({ what, found: ['json_budget'] })
    }
    // Many small unparsed extensions on one definition add up.
    const many = GlbBuilder.triangle()
    many.json.meshes[0].extensions = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`VENDOR_${i}`, { pad: 'x'.repeat(30) }]),
    )
    expect(codes(many.build())).toEqual(['json_budget'])
    const small = GlbBuilder.triangle()
    small.json.meshes[0].extras = { name: 'x'.repeat(900) }
    small.json.materials = [{ extensions: { KHR_materials_specular: { pad: 'x'.repeat(5000) } } }]
    accepted(small)
  })

  test('morph weights match the targets, which every primitive shares', () => {
    const morph = () => {
      const b = new GlbBuilder()
      const primitive = () => ({
        attributes: { POSITION: b.accessor({ type: 'VEC3', count: 3 }) },
        targets: [{ POSITION: b.accessor({ type: 'VEC3', count: 3 }) }],
      })
      b.json.meshes.push({ primitives: [primitive(), primitive()], weights: [0] })
      b.node({ mesh: 0, weights: [0.5] })
      return b
    }
    accepted(morph())
    const longMesh = morph()
    longMesh.json.meshes[0].weights = new Array(1000).fill(0)
    refused(longMesh, 'schema')
    const longNode = morph()
    longNode.json.nodes[0].weights = new Array(1000).fill(0)
    refused(longNode, 'schema')
    const meshless = morph()
    meshless.node({ weights: [0] })
    refused(meshless, 'schema')
    const uneven = morph()
    delete uneven.json.meshes[0].primitives[1].targets
    refused(uneven, 'schema')
  })

  test('an extension the loader knows only when listed is copied when it is not', () => {
    const b = GlbBuilder.triangle()
    b.json.materials = [{ extensions: { KHR_texture_transform: { pad: 'x'.repeat(2000) } } }]
    expect(codes(b.build())).toEqual(['json_budget'])
    b.json.extensionsUsed = ['KHR_texture_transform']
    accepted(b)
  })

  test('a light is named by its index, not by a string or an array', () => {
    const light = (id: unknown) => {
      const b = GlbBuilder.triangle()
      b.json.extensions = { KHR_lights_punctual: { lights: [{ type: 'point' }] } }
      b.node({ extensions: { KHR_lights_punctual: { light: id } } })
      return b
    }
    accepted(light(0))
    refused(light('0'), 'reference')
    refused(light([0]), 'reference')
    refused(light(1), 'reference')
  })

  test('a weights channel counts once per object it can animate', () => {
    const b = new GlbBuilder()
    const primitive = () => ({
      attributes: { POSITION: b.accessor({ type: 'VEC3', count: 3 }) },
      targets: [{ POSITION: b.accessor({ type: 'VEC3', count: 3 }) }],
    })
    b.node({ mesh: b.mesh([primitive(), primitive(), primitive()]) })
    const input = b.accessor({ type: 'SCALAR', count: 2 })
    const output = b.accessor({ type: 'SCALAR', count: 2 })
    b.json.animations = [
      {
        channels: [
          ...Array.from({ length: 5 }, () => ({
            sampler: 0,
            target: { node: 0, path: 'weights' },
          })),
          { sampler: 0, target: { node: 0, path: 'translation' } },
        ],
        samplers: [{ input, output }],
      },
    ]
    // Five weights channels × (the group + three primitives), and one translation channel.
    expect(inspectEmbeddedGlb(b.build()).measured?.maxAnimationChannels).toBe(5 * 4 + 1)
  })
})

// Exact figures, one term at a time, so that dropping any term of the loader figure fails a test.
describe('loader array bytes, term by term', () => {
  const loader = (b: GlbBuilder) => inspectEmbeddedGlb(b.build()).measured!.maxLoaderArrayBytes

  test('declared accessors, the BIN chunk and each loaded view', () => {
    // 36 declared + 36 BIN + one 36-byte view.
    expect(loader(GlbBuilder.triangle())).toBe(36 + 36 + 36)
  })

  test('an image view', () => {
    const b = GlbBuilder.triangle()
    b.image(pngHeader(8, 8), 'image/png')
    // The 64-byte header is in the BIN chunk and in its own view.
    expect(loader(b)).toBe(36 + (36 + 64) + (36 + 64))
  })

  test('sparse index and value views', () => {
    const b = new GlbBuilder()
    const position = b.accessor({
      type: 'VEC3',
      count: 3,
      bufferView: null,
      sparse: {
        count: 1,
        indices: { bufferView: b.zeroView(4), componentType: U16 },
        values: { bufferView: b.zeroView(12) },
      },
    })
    b.node({ mesh: b.mesh([{ attributes: { POSITION: position } }]) })
    expect(loader(b)).toBe(36 + (4 + 12) + (4 + 12))
  })

  test('a sparse accessor in a strided view, copied over its whole slice', () => {
    const b = new GlbBuilder()
    const view = b.zeroView(3 * 32, { byteStride: 32 })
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
    b.node({ mesh: b.mesh([{ attributes: { POSITION: position } }]) })
    const binAndViews = 96 + 4 + 12
    expect(loader(b)).toBe(36 + binAndViews + binAndViews + 3 * (32 - 12))
  })

  test('an interleaved normalized animation output, expanded over its slice per channel', () => {
    const b = GlbBuilder.triangle()
    const input = b.accessor({ type: 'SCALAR', count: 2 })
    const view = b.zeroView(16, { byteStride: 8 })
    const output = b.accessor({ type: 'VEC4', componentType: 5121, count: 2, bufferView: view })
    b.json.accessors[output].normalized = true
    b.json.animations = [
      {
        channels: [
          { sampler: 0, target: { node: 0, path: 'rotation' } },
          { sampler: 0, target: { node: 0, path: 'rotation' } },
        ],
        samplers: [{ input, output }],
      },
    ]
    const binAndViews = 36 + 8 + 16
    // Each channel: 2 elements × 8-byte stride ÷ 1-byte components, as 4-byte floats.
    expect(loader(b)).toBe(36 + 8 + 8 + binAndViews + binAndViews + 2 * (16 * 4))
  })

  test('skin joints, repeats included', () => {
    const b = GlbBuilder.triangle()
    b.json.skins = [{ joints: [0, 0, 0] }]
    expect(loader(b)).toBe(36 + 36 + 36 + 3 * (16 * 8 + 16 * 4))
  })
})

// The shipped catalog is the largest set of real files in the repository. It is not saved through
// admission, so this is a check of the check: what the stricter rules would say about real models.
describe('the built-in catalog', () => {
  const root = join(import.meta.dir, '../../../../apps/editor/public/items')
  const models = existsSync(root)
    ? readdirSync(root)
        .map((d) => join(root, d, 'model.glb'))
        .filter((f) => existsSync(f))
    : []

  test('only Draco compression, nothing else, is newly refused', () => {
    expect(models.length).toBeGreaterThan(100)
    let passed = 0
    for (const file of models) {
      const found = codes(new Uint8Array(readFileSync(file)))
      if (found.length === 0) passed++
      else expect({ file, found }).toEqual({ file, found: ['draco_not_supported'] })
    }
    expect(passed).toBeGreaterThan(0)
  })
})

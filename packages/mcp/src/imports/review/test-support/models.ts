/**
 * Model fixtures for the review tests: a real cube admission accepts, and the hostile cases of
 * core's admission tests (#37), rebuilt here because tests do not import another package's `src/`
 * (T-001). Nothing here is imported by production code.
 */
import { deflateSync } from 'node:zlib'
import type { FailureCode } from '@pascal-app/core/import-contract'

type Json = Record<string, any>

/** A glTF document and its binary chunk, to be changed by a test and then written. */
export class GlbFixture {
  constructor(
    public json: Json,
    public bin: Uint8Array,
  ) {}

  /** Appends bytes to the binary chunk (padded to 4) as a new bufferView; returns its index. */
  view(bytes: Uint8Array): number {
    const offset = this.bin.length
    const grown = new Uint8Array(offset + Math.ceil(bytes.length / 4) * 4)
    grown.set(this.bin)
    grown.set(bytes, offset)
    this.bin = grown
    this.json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length })
    return this.json.bufferViews.length - 1
  }

  /** An embedded image of which only the PNG header is real: enough for the size checks. */
  image(width: number, height: number): void {
    const header = new Uint8Array(33)
    header.set([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    ])
    new DataView(header.buffer).setUint32(16, width)
    new DataView(header.buffer).setUint32(20, height)
    this.json.images = [
      ...(this.json.images ?? []),
      { bufferView: this.view(header), mimeType: 'image/png' },
    ]
  }

  build(): Uint8Array {
    this.json.buffers = [{ ...this.json.buffers?.[0], byteLength: this.bin.length }]
    const raw = new TextEncoder().encode(JSON.stringify(this.json))
    const json = new Uint8Array(Math.ceil(raw.length / 4) * 4).fill(0x20)
    json.set(raw)
    const out = new Uint8Array(28 + json.length + this.bin.length)
    const v = new DataView(out.buffer)
    v.setUint32(0, 0x46546c67, true)
    v.setUint32(4, 2, true)
    v.setUint32(8, out.length, true)
    v.setUint32(12, json.length, true)
    v.setUint32(16, 0x4e4f534a, true)
    out.set(json, 20)
    v.setUint32(20 + json.length, this.bin.length, true)
    v.setUint32(24 + json.length, 0x004e4942, true)
    out.set(this.bin, 28 + json.length)
    return out
  }
}

/** A closed box, `size` metres, base centred on the origin, in one scene. */
export function cubeGlb(size: [number, number, number] = [1, 1, 1]): Uint8Array {
  return cubeFixture(size).build()
}

/** The cube before it is written, for a test to change. */
export function cubeFixture([w, h, d]: [number, number, number] = [1, 1, 1]): GlbFixture {
  const corners: number[] = []
  for (let i = 0; i < 8; i++)
    corners.push(i & 1 ? w / 2 : -w / 2, i & 2 ? h : 0, i & 4 ? d / 2 : -d / 2)
  const faces = [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ].flatMap(([a, b, c, e]) => [a!, b!, c!, a!, c!, e!])
  const cube = new GlbFixture(
    { asset: { version: '2.0' }, buffers: [], bufferViews: [], scene: 0, scenes: [{ nodes: [0] }] },
    new Uint8Array(),
  )
  const positions = cube.view(new Uint8Array(new Float32Array(corners).buffer))
  const indices = cube.view(new Uint8Array(new Uint16Array(faces).buffer))
  cube.json.accessors = [
    {
      bufferView: positions,
      componentType: 5126,
      count: 8,
      type: 'VEC3',
      min: [-w / 2, 0, -d / 2],
      max: [w / 2, h, d / 2],
    },
    { bufferView: indices, componentType: 5123, count: faces.length, type: 'SCALAR' },
  ]
  cube.json.meshes = [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }]
  cube.json.nodes = [{ mesh: 0 }]
  return cube
}

const hostile = (change: (cube: GlbFixture) => void): Uint8Array => {
  const cube = cubeFixture()
  change(cube)
  return cube.build()
}

/** Hostile model outputs, each with the failure code admission must end the job with. */
export const HOSTILE_GLBS: { name: string; data: Uint8Array; code: FailureCode }[] = [
  {
    name: 'an external buffer',
    data: hostile((b) => {
      b.json.buffers = [{ uri: 'model.bin' }]
    }),
    code: 'converter_output_invalid',
  },
  {
    name: 'an accessor larger than its view',
    data: hostile((b) => {
      b.json.accessors[1].count = 100_000
    }),
    code: 'converter_output_invalid',
  },
  {
    name: 'a node cycle',
    data: hostile((b) => {
      b.json.nodes.push({ children: [2] }, { children: [1] })
    }),
    code: 'converter_output_invalid',
  },
  {
    name: 'an unknown required extension',
    data: hostile((b) => {
      b.json.extensionsRequired = ['KHR_materials_variants']
    }),
    code: 'converter_output_invalid',
  },
  {
    name: 'Draco compression',
    data: hostile((b) => {
      b.json.extensionsUsed = ['KHR_draco_mesh_compression']
    }),
    code: 'capability_unsupported',
  },
  {
    name: 'an image wider than its ceiling',
    data: hostile((b) => b.image(4097, 16)),
    code: 'resource_budget_exceeded',
  },
  {
    name: 'no scene to show',
    data: hostile((b) => {
      delete b.json.scenes
      delete b.json.scene
    }),
    code: 'converter_output_invalid',
  },
  {
    name: 'a POSITION accessor without bounds',
    data: hostile((b) => {
      delete b.json.accessors[0].min
      delete b.json.accessors[0].max
    }),
    code: 'converter_output_invalid',
  },
  {
    name: 'a flat model',
    data: cubeGlb([1, 0, 1]),
    code: 'converter_output_invalid',
  },
]

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (bytes: Uint8Array) => {
  let c = 0xffffffff
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** A real, decodable PNG of one grey, `width` × `height`: what a fake renderer answers. */
export function solidPng(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length)
    out.set(new TextEncoder().encode(type), 4)
    out.set(data, 8)
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
    return out
  }
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header.set([8, 0, 0, 0, 0], 8)
  const rows = new Uint8Array((width + 1) * height).fill(0x80)
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', new Uint8Array(deflateSync(rows))),
    chunk('IEND', new Uint8Array()),
  ]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

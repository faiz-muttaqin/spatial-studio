/**
 * A small binary-glTF writer for tests: just enough to build the files the admission check must
 * accept or refuse, one finding at a time. Nothing here is a general exporter.
 */
const COMPONENT_BYTES: Record<number, number> = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
}
const TYPE_COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
}

export const F32 = 5126
export const U16 = 5123
export const U32 = 5125

type Json = Record<string, any>

export interface AccessorSpec {
  type: string
  componentType?: number
  count: number
  /** Default: allocate zeroed bytes in a fresh view. `null`: no view at all (a zero-filled accessor). */
  bufferView?: number | null
  byteOffset?: number
  sparse?: Json
}

export class GlbBuilder {
  readonly json: Json = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: 0 }],
    bufferViews: [],
    accessors: [],
    meshes: [],
    nodes: [],
  }
  private chunks: Uint8Array[] = []
  private length = 0

  /** Appends bytes (padded to 4) to the buffer and returns their offset. */
  data(bytes: Uint8Array): number {
    const offset = this.length
    const padded = new Uint8Array(Math.ceil(bytes.length / 4) * 4)
    padded.set(bytes)
    this.chunks.push(padded)
    this.length += padded.length
    return offset
  }

  view(offset: number, byteLength: number, extra: Json = {}): number {
    this.json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength, ...extra })
    return this.json.bufferViews.length - 1
  }

  zeroView(byteLength: number, extra: Json = {}): number {
    return this.view(this.data(new Uint8Array(byteLength)), byteLength, extra)
  }

  accessor(spec: AccessorSpec): number {
    const componentType = spec.componentType ?? F32
    const bytes = TYPE_COMPONENTS[spec.type]! * COMPONENT_BYTES[componentType]! * spec.count
    const a: Json = { componentType, count: spec.count, type: spec.type }
    if (spec.bufferView !== null) a.bufferView = spec.bufferView ?? this.zeroView(bytes)
    if (spec.byteOffset) a.byteOffset = spec.byteOffset
    if (spec.sparse) a.sparse = spec.sparse
    this.json.accessors.push(a)
    return this.json.accessors.length - 1
  }

  mesh(primitives: Json[]): number {
    this.json.meshes.push({ primitives })
    return this.json.meshes.length - 1
  }

  node(node: Json = {}): number {
    this.json.nodes.push(node)
    return this.json.nodes.length - 1
  }

  /** A mesh with the given primitive attributes (each `[type, componentType, count]`) on one node. */
  meshNode(attributes: Record<string, [string, number, number]>, extra: Json = {}): number {
    const accessors = Object.fromEntries(
      Object.entries(attributes).map(([name, [type, c, count]]) => [
        name,
        this.accessor({ type, componentType: c, count }),
      ]),
    )
    const mesh = this.mesh([{ attributes: accessors, ...extra }])
    return this.node({ mesh })
  }

  image(bytes: Uint8Array, mimeType: string): number {
    const bufferView = this.view(this.data(bytes), bytes.length)
    this.json.images = [...(this.json.images ?? []), { bufferView, mimeType }]
    return this.json.images.length - 1
  }

  /** The smallest valid item: one triangle on one node. */
  static triangle(): GlbBuilder {
    const b = new GlbBuilder()
    b.meshNode({ POSITION: ['VEC3', F32, 3] })
    return b
  }

  build(options: { totalBytes?: number } = {}): Uint8Array {
    const binary = (length: number) => {
      const out = new Uint8Array(Math.ceil(length / 4) * 4)
      let at = 0
      for (const c of this.chunks) {
        out.set(c, at)
        at += c.length
      }
      return out
    }
    const text = (length: number) => {
      this.json.buffers[0].byteLength = length
      const raw = new TextEncoder().encode(JSON.stringify(this.json))
      const padded = new Uint8Array(Math.ceil(raw.length / 4) * 4).fill(0x20)
      padded.set(raw)
      return padded
    }
    let length = Math.max(this.length, 4)
    let json = text(length)
    if (options.totalBytes !== undefined) {
      // The buffer length appears in the JSON, whose size can change with it: settle on a fixed point.
      for (let i = 0; i < 4; i++) {
        length = Math.max(options.totalBytes - 28 - json.length, this.length, 4)
        json = text(length)
      }
    }
    const bin = binary(length)
    const out = new Uint8Array(12 + 8 + json.length + 8 + bin.length)
    const v = new DataView(out.buffer)
    v.setUint32(0, 0x46546c67, true)
    v.setUint32(4, 2, true)
    v.setUint32(8, out.length, true)
    v.setUint32(12, json.length, true)
    v.setUint32(16, 0x4e4f534a, true)
    out.set(json, 20)
    v.setUint32(20 + json.length, bin.length, true)
    v.setUint32(24 + json.length, 0x004e4942, true)
    out.set(bin, 28 + json.length)
    return out
  }
}

// ---- header-only images: just enough bytes for a header parser, not decodable pictures

export function pngHeader(width: number, height: number, total = 64): Uint8Array {
  const b = new Uint8Array(Math.max(total, 33))
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  const v = new DataView(b.buffer)
  v.setUint32(16, width)
  v.setUint32(20, height)
  return b
}

export function jpegHeader(width: number, height: number): Uint8Array {
  // SOI, an APP0 segment to be skipped, then SOF0.
  const b = new Uint8Array(2 + 18 + 19)
  b.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00])
  const sof = 20
  b.set([0xff, 0xc0, 0x00, 0x11, 0x08], sof)
  const v = new DataView(b.buffer)
  v.setUint16(sof + 5, height)
  v.setUint16(sof + 7, width)
  return b
}

export function webpHeader(
  kind: 'VP8X' | 'VP8L' | 'VP8 ',
  width: number,
  height: number,
): Uint8Array {
  const b = new Uint8Array(40)
  const tag = (o: number, s: string) => {
    for (const [i, c] of [...s].entries()) b[o + i] = c.charCodeAt(0)
  }
  tag(0, 'RIFF')
  tag(8, 'WEBP')
  tag(12, kind)
  const v = new DataView(b.buffer)
  if (kind === 'VP8X') {
    for (let i = 0; i < 3; i++) {
      b[24 + i] = ((width - 1) >> (8 * i)) & 0xff
      b[27 + i] = ((height - 1) >> (8 * i)) & 0xff
    }
  } else if (kind === 'VP8L') {
    b[20] = 0x2f
    v.setUint32(21, (width - 1) | ((height - 1) << 14), true)
  } else {
    b.set([0x9d, 0x01, 0x2a], 23)
    v.setUint16(26, width, true)
    v.setUint16(28, height, true)
  }
  return b
}

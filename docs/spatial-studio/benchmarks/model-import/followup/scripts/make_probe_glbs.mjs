// Generate GLB probes for the asset-limit experiments. Plain Node 22, no dependencies.
//   node make_probe_glbs.mjs boundary <out-dir>
//   node make_probe_glbs.mjs tiers <out-dir> <MiB>...
import fs from 'node:fs'
import zlib from 'node:zlib'

const MiB = 1024 * 1024
const align = (n) => (n + 3) & ~3

function pack(json, bin) {
  let text = Buffer.from(JSON.stringify(json))
  text = Buffer.concat([text, Buffer.alloc(align(text.length) - text.length, 0x20)])
  const data = Buffer.concat([bin, Buffer.alloc(align(bin.length) - bin.length)])
  const head = Buffer.alloc(20)
  head.writeUInt32LE(0x46546c67, 0)
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(28 + text.length + data.length, 8)
  head.writeUInt32LE(text.length, 12)
  head.writeUInt32LE(0x4e4f534a, 16)
  const binHead = Buffer.alloc(8)
  binHead.writeUInt32LE(data.length, 0)
  binHead.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([head, text, binHead, data])
}

function triangle(padding = 0, edit = (json) => json) {
  const bin = Buffer.alloc(36 + padding)
  bin.writeFloatLE(1, 12)
  bin.writeFloatLE(1, 28)
  const views = [{ buffer: 0, byteOffset: 0, byteLength: 36 }]
  if (padding) views.push({ buffer: 0, byteOffset: 36, byteLength: padding })
  return pack(
    edit({
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      ],
      bufferViews: views,
      buffers: [{ byteLength: bin.length }],
    }),
    bin,
  )
}

function ofExactSize(total) {
  let padding = total - triangle(4).length + 4
  for (let i = 0; i < 8; i++) {
    const glb = triangle(padding)
    if (glb.length === total) return glb
    padding += total - glb.length
  }
  throw new Error(`cannot build a GLB of exactly ${total} bytes`)
}

function solidPng(side) {
  const crc = (buf) => zlib.crc32(buf) >>> 0
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(side, 0)
  header.writeUInt32BE(side, 4)
  header.set([8, 6, 0, 0, 0], 8)
  const raw = Buffer.alloc((side * 4 + 1) * side)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function texturedQuad(side) {
  const png = solidPng(side)
  const positions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer)
  const uv = Buffer.from(new Float32Array([0, 0, 1, 0, 0, 1]).buffer)
  const bin = Buffer.concat([positions, uv, png])
  return pack(
    {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, doubleSided: true }],
      textures: [{ source: 0 }],
      images: [{ bufferView: 2, mimeType: 'image/png' }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 24 },
        { buffer: 0, byteOffset: 60, byteLength: png.length },
      ],
      buffers: [{ byteLength: bin.length }],
    },
    bin,
  )
}

function manyNodes(count) {
  return triangle(0, (json) => {
    json.nodes = Array.from({ length: count }, (_, i) => ({ mesh: 0, translation: [i % 1000, 0, 0] }))
    json.scenes[0].nodes = json.nodes.map((_, i) => i)
    return json
  })
}

// A valid indexed height-field of roughly `targetBytes`, split into primitives that stay
// under the validator's 4,000,000-per-accessor cap.
function tier(targetBytes) {
  const side = 250
  const vertices = (side + 1) ** 2
  const triangles = side * side * 2
  const bytesPerPatch = vertices * 24 + triangles * 12
  const patches = Math.floor((targetBytes - 256 * 1024) / bytesPerPatch)
  const bin = Buffer.alloc(patches * bytesPerPatch)
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [] }],
    nodes: [],
    meshes: [],
    materials: [{ doubleSided: true }],
    accessors: [],
    bufferViews: [],
    buffers: [{ byteLength: bin.length }],
  }
  let offset = 0
  const columns = Math.ceil(Math.sqrt(patches))
  for (let p = 0; p < patches; p++) {
    const attr = new Float32Array(bin.buffer, bin.byteOffset + offset, vertices * 6)
    let max = -Infinity
    let min = Infinity
    for (let y = 0, k = 0; y <= side; y++)
      for (let x = 0; x <= side; x++, k += 6) {
        const h = Math.fround(0.02 * Math.sin(x * 0.11 + p) * Math.cos(y * 0.07))
        attr.set([x / side, h, y / side, 0, 1, 0], k)
        if (h > max) max = h
        if (h < min) min = h
      }
    const index = new Uint32Array(bin.buffer, bin.byteOffset + offset + vertices * 24, triangles * 3)
    for (let y = 0, k = 0; y < side; y++)
      for (let x = 0; x < side; x++, k += 6) {
        const a = y * (side + 1) + x
        index.set([a, a + side + 1, a + 1, a + 1, a + side + 1, a + side + 2], k)
      }
    const v = json.bufferViews.length
    json.bufferViews.push(
      { buffer: 0, byteOffset: offset, byteLength: vertices * 24, byteStride: 24, target: 34962 },
      { buffer: 0, byteOffset: offset + vertices * 24, byteLength: triangles * 12, target: 34963 },
    )
    const a = json.accessors.length
    json.accessors.push(
      { bufferView: v, componentType: 5126, count: vertices, type: 'VEC3', min: [0, min, 0], max: [1, max, 1] },
      { bufferView: v, byteOffset: 12, componentType: 5126, count: vertices, type: 'VEC3' },
      { bufferView: v + 1, componentType: 5125, count: triangles * 3, type: 'SCALAR' },
    )
    json.meshes.push({
      primitives: [{ attributes: { POSITION: a, NORMAL: a + 1 }, indices: a + 2, material: 0 }],
    })
    json.nodes.push({ mesh: p, translation: [(p % columns) * 1.05, 0, Math.floor(p / columns) * 1.05] })
    json.scenes[0].nodes.push(p)
    offset += bytesPerPatch
  }
  return { glb: pack(json, bin), triangles: patches * triangles }
}

const [mode, out, ...rest] = process.argv.slice(2)
fs.mkdirSync(out, { recursive: true })
const write = (name, data) => {
  fs.writeFileSync(`${out}/${name}`, data)
  console.log(JSON.stringify({ file: name, bytes: data.length }))
}

if (mode === 'boundary') {
  write('size-16MiB-minus-4.glb', ofExactSize(16 * MiB - 4))
  write('size-16MiB-exact.glb', ofExactSize(16 * MiB))
  write('size-16MiB-plus-4.glb', ofExactSize(16 * MiB + 4))
  write('size-16MiB-plus-512KiB.glb', ofExactSize(16 * MiB + 512 * 1024))
  write('size-18MiB.glb', ofExactSize(18 * MiB))
  const good = triangle()
  write('valid-triangle.glb', good)
  write('truncated.glb', good.subarray(0, good.length - 24))
  const badMagic = Buffer.from(good)
  badMagic.writeUInt32LE(0, 0)
  write('bad-magic.glb', badMagic)
  const badLength = Buffer.from(good)
  badLength.writeUInt32LE(good.length + 400, 8)
  write('wrong-declared-length.glb', badLength)
  write('external-uri.glb', triangle(0, (j) => ((j.buffers[0].uri = 'https://example.invalid/x.bin'), j)))
  write('view-out-of-range.glb', triangle(0, (j) => ((j.bufferViews[0].byteLength = 1 << 20), j)))
  write('accessor-count-over-4M.glb', triangle(0, (j) => ((j.accessors[0].count = 4_000_001), j)))
  write('accessor-count-4M-tiny-buffer.glb', triangle(0, (j) => ((j.accessors[0].count = 4_000_000), j)))
  write('broken-accessor-view.glb', triangle(0, (j) => ((j.accessors[0].bufferView = 99), j)))
  write('node-cycle.glb', triangle(0, (j) => ((j.nodes[0].children = [0]), j)))
  write('unknown-required-extension.glb', triangle(0, (j) => ((j.extensionsUsed = j.extensionsRequired = ['ACME_not_real']), j)))
  write('texture-16384.glb', texturedQuad(16384))
  write('nodes-200k.glb', manyNodes(200_000))
} else if (mode === 'tiers') {
  for (const mib of rest.map(Number)) {
    const { glb, triangles } = tier(mib * MiB)
    write(`tier-${mib}MiB.glb`, glb)
    console.log(JSON.stringify({ file: `tier-${mib}MiB.glb`, triangles }))
  }
} else {
  throw new Error(`unknown mode ${mode}`)
}

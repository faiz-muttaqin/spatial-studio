// A stand-in converter baked into a test image derived from the real worker image (see
// `../../slot-image.test.ts`), so that the worker runs it with the production mounts and
// options. Plain JavaScript for the image's Node. Never in the real image.
//
//   node image-fake-converter.mjs succeed | sleep | ignore-term
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const mode = process.argv[2]
const out = process.env.IMPORT_ATTEMPT_ROOT
const request = JSON.parse(readFileSync(process.env.IMPORT_REQUEST_FILE, 'utf8'))
const hold = () => setInterval(() => {}, 1000)

/** A tetrahedron, one node, one scene: a GLB the application's admission and review accept. */
function tetrahedronGlb() {
  const bin = Buffer.alloc(72)
  const positions = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]
  for (const [i, v] of positions.entries()) bin.writeFloatLE(v, i * 4)
  for (const [i, v] of [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3].entries())
    bin.writeUInt16LE(v, 48 + i * 2)
  const document = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 48 },
      { buffer: 0, byteOffset: 48, byteLength: 24 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 1] },
      { bufferView: 1, componentType: 5123, count: 12, type: 'SCALAR' },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  }
  const json = Buffer.from(JSON.stringify(document))
  const jsonChunk = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)])
  const chunk = (type, body) => {
    const head = Buffer.alloc(8)
    head.writeUInt32LE(body.length, 0)
    head.writeUInt32LE(type, 4)
    return Buffer.concat([head, body])
  }
  const header = Buffer.alloc(12)
  header.writeUInt32LE(0x46546c67, 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(12 + 8 + jsonChunk.length + 8 + bin.length, 8)
  return Buffer.concat([header, chunk(0x4e4f534a, jsonChunk), chunk(0x004e4942, bin)])
}

function succeed() {
  const bytes = tetrahedronGlb()
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  writeFileSync(join(out, 'output', 'model.glb'), bytes)
  const one = 1
  const budget = {
    maxBytes: one,
    maxTriangles: one,
    maxNodes: one,
    maxPrimitives: one,
    maxMaterials: one,
    maxImageSidePx: one,
    maxTotalImagePixels: one,
    maxDecodedTextureBytes: one,
    maxDecodedAccessorBytes: one,
    maxAnimationChannels: one,
    maxLoaderArrayBytes: one,
  }
  const at = new Date().toISOString()
  const result = {
    contractVersion: '1.0',
    status: 'succeeded',
    outputs: [
      { role: 'master', path: 'model.glb', bytes: bytes.length, sha256, mediaType: 'model/gltf-binary' },
    ],
    report: {
      contractVersion: '1.0',
      jobId: request.jobId,
      attemptId: request.attemptId,
      converter: { route: 'blender', tools: [] },
      applicationGitSha: request.applicationGitSha,
      sourceManifestSha256: request.manifest.manifestSha256,
      outputSha256: { 'model.glb': sha256 },
      resolvedProfile: {},
      appliedTessellation: { linearDeflectionMm: null, angularDeflectionDeg: null },
      timing: { startedAt: at, finishedAt: at, wallTimeMs: 1 },
      resources: { peakMemoryBytes: 0, cpuTimeMs: 0 },
      units: {
        source: { system: 'm', metresPerUnit: 1, evidence: 'assumed' },
        normalizedTo: 'metres-y-up',
        normalizations: [],
      },
      hierarchy: 'none',
      coverage: [],
      dependencies: [],
      dependencyDiscovery: 'direct-references-only',
      budgets: { limits: budget, measured: budget, exceeded: [] },
      reductions: [],
      warnings: [],
      fidelity: [],
      repeatability: 'unverified',
      safeToReview: true,
      eligibleForPublication: false,
    },
  }
  writeFileSync(join(out, '.result.json.partial'), JSON.stringify(result))
  renameSync(join(out, '.result.json.partial'), join(out, 'result.json'))
}

if (mode === 'succeed') {
  writeFileSync(
    join(out, 'logs', 'seen.json'),
    JSON.stringify({ env: Object.keys(process.env).sort(), uid: process.getuid() }),
  )
  succeed()
} else if (mode === 'sleep') {
  writeFileSync(join(out, 'logs', 'pid.txt'), String(process.pid))
  hold()
} else if (mode === 'ignore-term') {
  // A converter that ignores SIGTERM and has a child in its group.
  process.on('SIGTERM', () => {})
  spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], {
    stdio: 'ignore',
  })
  writeFileSync(join(out, 'logs', 'pid.txt'), String(process.pid))
  hold()
} else throw new Error(`unknown mode ${mode}`)

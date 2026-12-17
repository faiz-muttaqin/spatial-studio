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

function succeed() {
  const bytes = Buffer.from('glTF model bytes')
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

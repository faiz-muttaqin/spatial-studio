/**
 * Differential check of bench/capture.py against Spatial Studio's own code, and a run over the repository's
 * existing synthetic scan fixture. Needs bun and the repository's packages installed.
 *
 *   LAB=/path/to/lab bun tools/reconstruction-bench/bench/tests/check-against-core.ts
 *
 * 1. The Android-written fixture must satisfy core's zod schemas.
 * 2. Every sampled depth pixel, back-projected from the scene capture.py wrote, must land on the same pixel and
 *    depth when projected with core's `projectToKeyframe` and the pose as the bundle stores it.
 * 3. A bundle produced by scripts/dev-synthetic-scan.ts must read as it should: photos only, one paused frame.
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  CapturePlaneSetSchema,
  CaptureSessionManifestV2Schema,
  DepthKeyframeIndexSchema,
  projectToKeyframe,
  RgbKeyframeIndexSchema,
  ScanBundleMetadataSchema,
} from '../../../../packages/core/src/capture'

const lab = process.env.LAB
if (!lab) throw new Error('set LAB to the benchmark data folder')
const tool = resolve(import.meta.dir, '../..')
const fixture = join(import.meta.dir, 'fixtures/android-session')
const work = mkdtempSync(join(lab, 'check-core-'))
const inLab = (path: string) => path.replace(lab, '/lab')
const read = (bundle: string, out: string) =>
  JSON.parse(execFileSync(join(tool, 'lab.sh'), ['python', '/bench/capture.py', bundle, inLab(out)], { encoding: 'utf8' }))
let failures = 0
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures += 1
}

try {
  const json = (name: string) => JSON.parse(readFileSync(join(fixture, name), 'utf8'))
  const manifest = CaptureSessionManifestV2Schema.safeParse(json('manifest.json'))
  check(manifest.success, 'Android manifest satisfies CaptureSessionManifestV2Schema')
  check(ScanBundleMetadataSchema.safeParse(json('manifest.json').metadata).success, 'its metadata satisfies ScanBundleMetadataSchema')
  const rgb = RgbKeyframeIndexSchema.parse(json('keyframes.json'))
  const depth = DepthKeyframeIndexSchema.parse(json('depth.json'))
  check(CapturePlaneSetSchema.safeParse(json('planes.json')).success, 'its planes satisfy CapturePlaneSetSchema')

  mkdirSync(join(work, 'bundle'))
  execFileSync('cp', ['-r', `${fixture}/.`, join(work, 'bundle')])
  read(inLab(join(work, 'bundle')), join(work, 'scene'))
  const scene = JSON.parse(readFileSync(join(work, 'scene/scene.json'), 'utf8'))
  let pixels = 0
  let worstPx = 0
  let worstM = 0
  for (const frame of scene.frames) {
    const stored = rgb.frames.find((f) => f.id === frame.capture_id)
    const entry = depth.frames.find((f) => f.rgbKeyframeId === frame.capture_id)
    if (!stored?.pose || !entry) throw new Error(`fixture has no pose or depth for ${frame.capture_id}`)
    const [fx, fy, cx, cy] = frame.depth_k as number[]
    const p = frame.pose as number[][]
    for (let v = 3; v < entry.height; v += 11) {
      for (let u = 5; u < entry.width; u += 17) {
        const d = 2.5
        const c = [((u - cx!) / fx!) * d, ((v - cy!) / fy!) * d, d, 1]
        const world = [0, 1, 2].map((r) => p[r]!.reduce((sum, x, i) => sum + x * c[i]!, 0)) as [number, number, number]
        const hit = projectToKeyframe(world, stored.pose, entry.intrinsics, entry.width, entry.height)
        if (!hit) throw new Error(`core projects a point of ${frame.capture_id} outside its image`)
        worstPx = Math.max(worstPx, Math.abs(hit.u - u), Math.abs(hit.v - v))
        worstM = Math.max(worstM, Math.abs(hit.depth - d))
        pixels += 1
      }
    }
  }
  check(pixels > 200 && worstPx < 0.01 && worstM < 1e-3, `${pixels} pixels agree with core's projectToKeyframe (worst ${worstPx.toExponential(1)} px, ${worstM.toExponential(1)} m)`)

  const repo = join(work, 'repo-fixture')
  mkdirSync(join(repo, 'artifacts'), { recursive: true })
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const sha = new URL(request.url).pathname.match(/^\/api\/artifacts\/([0-9a-f]{64})$/)?.[1]
      if (request.method === 'PUT' && sha) writeFileSync(join(repo, 'artifacts', sha), new Uint8Array(await request.arrayBuffer()))
      return Response.json({})
    },
  })
  // The script attaches its bundle to a project after uploading it; only the upload matters here.
  await new Promise((done) => {
    spawn(process.execPath, [resolve(tool, '../../scripts/dev-synthetic-scan.ts'), '--origin', `http://127.0.0.1:${server.port}`, '--keyframes', '6'], { stdio: 'ignore', env: { ...process.env, PASCAL_SCENE_API_TOKEN: '' } }).on('exit', done)
  })
  server.stop(true)
  const found = readdirSync(join(repo, 'artifacts')).find((name) => {
    try {
      return JSON.parse(readFileSync(join(repo, 'artifacts', name), 'utf8')).schemaVersion === 2
    } catch {
      return false
    }
  })
  check(Boolean(found), 'scripts/dev-synthetic-scan.ts produced a V2 manifest')
  if (found) {
    writeFileSync(join(repo, 'manifest.json'), readFileSync(join(repo, 'artifacts', found)))
    const report = read(inLab(repo), join(work, 'repo-scene'))
    check(report.keyframes.accepted === 5 && report.keyframes.refused.tracking_paused === 1, 'its 6 photos read as 5 keyframes and 1 refused paused frame')
    check(report.depth.listed === 0 && report.warnings.includes('the bundle has no depth-keyframes stream'), 'it is reported as having no depth')
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
process.exit(failures ? 1 : 0)

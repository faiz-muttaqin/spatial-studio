import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { CaptureBundleManifestSchema } from '@pascal-app/core/capture'
import { ScanNode } from '@pascal-app/core/schema'
import { SceneBridge } from '../bridge/scene-bridge'
import { sourcePath } from '../imports/contract'
import type { ImportQueue } from '../imports/queue/store'
import { GIT_SHA, openQueue, tempDir } from '../imports/queue/test-support/fixtures'
import { cannedRunner } from '../imports/queue/test-support/runners'
import { publishImportJob } from '../imports/review/publish'
import { cubeFixture } from '../imports/review/test-support/models'
import { ImportUploadStore } from '../imports/upload'
import { ImportWorker } from '../imports/worker/loop'
import { createSceneOperations } from '../operations'
import { WorkspaceItems } from '../storage/workspace-items'
import { registerScanReconstructionTools } from './scan-reconstruction'

// Synthetic captures only: no real capture data is committed.

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

let dir: string
let cleanup: () => void
let databasePath: string
let library: WorkspaceItems
let uploads: ImportUploadStore
let queue: ImportQueue

beforeEach(async () => {
  ;({ dir, cleanup } = tempDir('scan-reconstruction-'))
  databasePath = join(dir, 'pascal.db')
  library = new WorkspaceItems(databasePath)
  uploads = await ImportUploadStore.open({ databasePath, sweepIntervalMs: 0 })
  queue = await openQueue(databasePath)
})

afterEach(() => {
  uploads.close()
  queue.close()
  cleanup()
})

/**
 * A capture in the artifact store: `count` keyframes with stand-in JPEG bytes and 8 x 6 raw depth
 * (the packer reads sizes and hashes, not pixels). Keyframes in `paused` are not tracked; with
 * `depth: false` no keyframe has depth. Returns the manifest's hash.
 */
async function storeCapture(
  options: { count?: number; paused?: string[]; depth?: boolean; session?: string } = {},
) {
  const put = async (bytes: Uint8Array) => {
    await library.artifacts.put(sha(bytes), bytes)
    return { uri: `/api/artifacts/${sha(bytes)}`, sha256: sha(bytes) }
  }
  const rgb = []
  const depth = []
  for (let i = 1; i <= (options.count ?? 4); i += 1) {
    const id = `kf-${i}`
    const image = new Uint8Array(500).fill(i)
    image.set([0xff, 0xd8, 0xff])
    rgb.push({
      id,
      timestamp: i,
      image: await put(image),
      width: 64,
      height: 48,
      intrinsics: { fx: 50, fy: 50, cx: 32, cy: 24 },
      pose: IDENTITY,
      trackingState: options.paused?.includes(id) ? 'paused' : 'tracking',
    })
    if (options.depth === false) continue
    depth.push({
      id: `d-${i}`,
      rgbKeyframeId: id,
      timestamp: i,
      width: 8,
      height: 6,
      intrinsics: { fx: 6.25, fy: 6.25, cx: 4, cy: 3 },
      depth: await put(new Uint8Array(96).fill(i)),
      confidence: null,
      kind: 'raw',
    })
  }
  const stream = async (kind: string, frames: unknown[]) => ({
    id: kind,
    kind,
    frameId: 'world',
    artifact: { id: kind, mediaType: 'application/json', ...(await put(encode({ frames }))) },
  })
  const manifest = encode({
    schemaVersion: 2,
    sessionId: options.session ?? 'session-1',
    coordinateFrames: [{ id: 'world', convention: 'arcore-world' }],
    streams: [await stream('rgb-keyframes', rgb), await stream('depth-keyframes', depth)],
    metadata: { provider: 'android-arcore' },
  })
  await library.artifacts.put(sha(manifest), manifest)
  return sha(manifest)
}

/** A scene with one scan per entry, and a client on the two tools. */
async function connect(scans: Array<{ id: string; manifest: string | null; url?: string }>) {
  const bridge = new SceneBridge()
  bridge.setScene({}, [])
  bridge.loadDefault()
  const json = bridge.exportJSON()
  const nodes = json.nodes as Record<string, any>
  const level = Object.values(nodes).find((node) => node.type === 'level')
  for (const scan of scans) {
    nodes[scan.id] = ScanNode.parse({
      id: scan.id,
      parentId: level.id,
      name: 'Living room/scan',
      url: scan.url ?? null,
      captureSession: {
        sessionId: 'session-1',
        schemaVersion: 2,
        ...(scan.manifest ? { manifestUrl: `/api/artifacts/${scan.manifest}` } : {}),
      },
    })
    level.children = [...(level.children ?? []), scan.id]
  }
  bridge.loadJSON({ ...json, nodes })
  const operations = createSceneOperations({ bridge })
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  registerScanReconstructionTools(server, operations, {
    imports: {
      store: async () => uploads,
      review: async () => ({ queue, library }),
      principal: 'admin',
    },
    artifacts: library.artifacts,
  })
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return { client, operations }
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as Array<{ text: string }>)[0]!.text
  return { isError: result.isError === true, body: JSON.parse(text) }
}

/** The worker's run of a queued job, with a canned converter writing `model`; then publication. */
async function convertAndPublish(jobId: string, model: Uint8Array) {
  await new ImportWorker({
    queue,
    runner: cannedRunner('succeed', { model }),
    applicationGitSha: GIT_SHA,
  }).runOnce()
  expect(queue.getJob(jobId)!.state).toBe('review_ready')
  const published = await publishImportJob(queue, library, jobId)
  expect(published.ok).toBe(true)
}

/** A model whose scene says it is a reconstruction of the capture with this manifest hash. */
function reconstructionGlb(manifestSha256: string) {
  const cube = cubeFixture([4, 2.6, 3])
  cube.json.scenes[0].extras = {
    method: 'tsdf-fusion',
    capture: { sessionId: 'session-1', manifestSha256 },
  }
  return cube.build()
}

describe('reconstruct_scan', () => {
  test('packs the stored capture and queues it as one import job, through the upload store', async () => {
    const manifest = await storeCapture({ count: 4, paused: ['kf-2'] })
    const { client } = await connect([{ id: 'scan_room0001', manifest }])

    const { isError, body } = await call(client, 'reconstruct_scan', { scanId: 'scan_room0001' })
    expect(isError).toBe(false)
    expect(body.job).toMatchObject({ state: 'queued', profile: 'balanced' })
    expect(body.bundle).toMatchObject({
      keyframes: 3,
      keyframesUsable: 3,
      keyframesListed: 4,
      leftOutForSize: 0,
      skipped: { 'not-tracking': 1 },
      depthRangeFactor: null,
    })

    // The job holds exactly the bundle, verified and in place, with its manifest hash recorded.
    const job = uploads.getImportJob(body.job.id)!
    expect(job.state).toBe('queued')
    expect(job.manifestSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(job.files).toEqual([
      expect.objectContaining({
        path: 'Living room scan reconstruction.scanbundle',
        role: 'primary',
        bytes: body.bundle.bytes,
        sha256: body.bundle.sha256,
        state: 'present',
      }),
    ])
    const stored = readFileSync(sourcePath(uploads.root, job.id, job.files[0]!.id))
    expect(sha(stored)).toBe(body.bundle.sha256)
    // The bundle names the scan's own capture manifest.
    const start = stored.indexOf('{"format"')
    const bundle = CaptureBundleManifestSchema.parse(
      JSON.parse(stored.subarray(start, stored.indexOf('}', start) + 1).toString('utf8')),
    )
    expect(bundle.captureManifestSha256).toBe(manifest)
    expect(bundle.keyframes).toEqual(['kf-1', 'kf-3', 'kf-4'])
  })

  test('passes the depth range factor and the keyframe limit on', async () => {
    const manifest = await storeCapture({ count: 6 })
    const { client } = await connect([{ id: 'scan_room0001', manifest }])
    const { body } = await call(client, 'reconstruct_scan', {
      scanId: 'scan_room0001',
      maxKeyframes: 3,
      depthRangeFactor: 1.0174,
    })
    expect(body.bundle).toMatchObject({ keyframes: 3, leftOutForSize: 3, depthRangeFactor: 1.0174 })
  })

  test('refuses a scan it cannot reconstruct, with a code, and creates no job', async () => {
    const noDepth = await storeCapture({ depth: false })
    const { client } = await connect([
      { id: 'scan_nodepth01', manifest: noDepth },
      { id: 'scan_nocapture', manifest: null },
      { id: 'scan_missing01', manifest: 'f'.repeat(64) },
    ])
    const code = async (args: Record<string, unknown>) => {
      const { isError, body } = await call(client, 'reconstruct_scan', args)
      expect(isError).toBe(true)
      return body.code
    }
    expect(await code({ scanId: 'scan_nodepth01' })).toBe('no_depth')
    expect(await code({ scanId: 'scan_nocapture' })).toBe('scan_has_no_capture')
    expect(await code({ scanId: 'scan_missing01' })).toBe('scan_manifest_missing')
    expect(await code({ scanId: 'scan_nothere01' })).toBe('scan_not_found')
    expect(uploads.listImportJobs('admin')).toEqual([])
  })
})

describe('attach_scan_reconstruction', () => {
  test("makes the published reconstruction the scan's model layer", async () => {
    const manifest = await storeCapture()
    const { client, operations } = await connect([
      { id: 'scan_room0001', manifest, url: `artifact://${'a'.repeat(64)}` },
    ])
    const { body: started } = await call(client, 'reconstruct_scan', { scanId: 'scan_room0001' })
    const jobId = started.job.id

    // Before publication it is refused with the job's state.
    const early = await call(client, 'attach_scan_reconstruction', {
      scanId: 'scan_room0001',
      jobId,
    })
    expect(early.body).toMatchObject({ code: 'not_published', state: 'queued' })

    await convertAndPublish(jobId, reconstructionGlb(manifest))
    const { isError, body } = await call(client, 'attach_scan_reconstruction', {
      scanId: 'scan_room0001',
      jobId,
    })
    expect(isError).toBe(false)
    const itemId = queue.getJob(jobId)!.published_item_id
    expect(body).toMatchObject({
      scanId: 'scan_room0001',
      itemId,
      replaced: `artifact://${'a'.repeat(64)}`,
    })
    expect(body.url).toMatch(/^artifact:\/\/[0-9a-f]{64}$/)
    const node = operations.getNode('scan_room0001' as never) as ScanNode
    expect(node.url).toBe(body.url)
    expect(node.layers.model).toBe(true)
    // Attaching again changes nothing.
    const again = await call(client, 'attach_scan_reconstruction', {
      scanId: 'scan_room0001',
      jobId,
    })
    expect(again.body.replaced).toBeUndefined()
  })

  test('refuses a model that is not a reconstruction of this scan’s capture', async () => {
    const manifest = await storeCapture()
    const other = await storeCapture({ session: 'session-2' })
    const { client } = await connect([
      { id: 'scan_room0001', manifest },
      { id: 'scan_room0002', manifest: other },
    ])
    const start = async (scanId: string) =>
      (await call(client, 'reconstruct_scan', { scanId })).body.job.id as string

    const plain = await start('scan_room0001')
    await convertAndPublish(plain, cubeFixture([1, 1, 1]).build())
    const fromOther = await start('scan_room0002')
    await convertAndPublish(fromOther, reconstructionGlb(other))

    const attach = (jobId: string) =>
      call(client, 'attach_scan_reconstruction', { scanId: 'scan_room0001', jobId })
    expect((await attach(plain)).body.code).toBe('not_a_reconstruction')
    expect((await attach(fromOther)).body.code).toBe('other_capture')
    expect((await attach('nosuchjob000000000')).body.code).toBe('not_found')
  })
})

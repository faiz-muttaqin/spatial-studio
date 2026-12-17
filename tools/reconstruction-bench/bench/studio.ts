/**
 * Stage F: take a reconstruction through a running Spatial Studio and read it back.
 *
 * usage: STUDIO=http://127.0.0.1:4399 TOKEN=... bun studio.ts NAME MODEL.glb [BUNDLE_DIR]
 * The GLB becomes the mesh of a scan node (reference layer), placed at the `scanOffsetM` that to_glb.py
 * recorded so it lines up with the capture frame; the capture bundle, when given, is a second scan node.
 * The scene is saved, read back and compared. (The item library takes a session cookie: see shots.mjs.)
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachScanToGraph } from '../../../apps/editor/lib/scan/attach'
import { CaptureSessionManifestV2Schema } from '../../../packages/core/src/capture'
import { ScanNode } from '../../../packages/core/src/schema'

const [name = 'bench', glbPath = '', bundle] = process.argv.slice(2)
const base = process.env.STUDIO ?? 'http://127.0.0.1:4399'
const headers = { authorization: `Bearer ${process.env.TOKEN ?? ''}` }
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
let limited = 0
const call = async (path: string, init: RequestInit = {}) => {
  let response = await fetch(base + path, { ...init, headers: { ...headers, ...init.headers } })
  while (response.status === 429) {
    limited += 1
    await Bun.sleep(1000 * Number(response.headers.get('retry-after') ?? 5))
    response = await fetch(base + path, { ...init, headers: { ...headers, ...init.headers } })
  }
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path}: ${response.status} ${(await response.text()).slice(0, 300)}`)
  return response
}
const put = async (bytes: Uint8Array) => {
  const hash = sha(bytes)
  await call(`/api/artifacts/${hash}`, { method: 'PUT', body: bytes as BodyInit })
  return hash
}

const glb = new Uint8Array(readFileSync(glbPath))
const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + new DataView(glb.buffer, glb.byteOffset).getUint32(12, true))))
const offset: [number, number, number] = json.scenes[json.scene ?? 0].extras?.scanOffsetM ?? [0, 0, 0]
const position = json.accessors[json.meshes[0].primitives[0].attributes.POSITION]
const size = position.max.map((value: number, axis: number) => value - position.min[axis])

const model = await put(glb)
let graph: Parameters<typeof attachScanToGraph>[0] = { nodes: {}, rootNodeIds: [] } as never
let uploaded = 0
let manifestUrl = ''
if (bundle) {
  for (const file of readdirSync(join(bundle, 'artifacts'))) {
    await put(new Uint8Array(readFileSync(join(bundle, 'artifacts', file))))
    uploaded += 1
  }
  const manifest = new Uint8Array(readFileSync(join(bundle, 'manifest.json')))
  CaptureSessionManifestV2Schema.parse(JSON.parse(new TextDecoder().decode(manifest)))
  manifestUrl = `/api/artifacts/${await put(manifest)}`
}
const attached = await attachScanToGraph(graph, { name: 'Capture', sessionId: `bench-${name}`, manifestUrl: manifestUrl || `/api/artifacts/${model}` })
graph = attached.graph
const nodes = graph.nodes as Record<string, { children?: string[] }>
if (!bundle) {
  delete nodes[attached.scanId]
  nodes[attached.levelId]!.children = []
}
const mesh = ScanNode.parse({ name: 'Reconstructed mesh', parentId: attached.levelId, url: `/api/artifacts/${model}`, position: offset })
nodes[mesh.id] = mesh as never
nodes[attached.levelId]!.children = [...(nodes[attached.levelId]!.children ?? []), mesh.id]

const created = await (await call('/api/scenes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, graph }) })).json()
const id = created.id ?? created.scene?.id
const back = await (await call(`/api/scenes/${id}`)).json()
const stored = (back.graph ?? back.scene?.graph).nodes[mesh.id]
const bytes = new Uint8Array(await (await call(stored.url)).arrayBuffer())
console.log(
  JSON.stringify({
    sceneId: id,
    size_m: size.map((value: number) => Math.round(value * 1000) / 1000),
    bundle_artifacts: uploaded,
    rate_limited: limited,
    mesh_bytes_identical: sha(bytes) === model,
    scan_scale: stored.scale,
    scan_position: stored.position,
    glb_offset: offset,
  }),
)

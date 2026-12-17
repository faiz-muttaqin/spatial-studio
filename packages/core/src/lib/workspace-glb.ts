import { z } from 'zod'
import {
  DESKTOP_DELIVERY_BUDGET,
  exceededBudgets,
  type OutputBudget,
} from '../import-contract/budgets'
import { type ImageMime, imageSize } from './glb-image-header'

export const MAX_ITEM_BYTES = 16 * 1024 * 1024

/**
 * What a new item must satisfy to enter the library: the contract's desktop-delivery ceilings
 * (docs/spatial-studio/MODEL-IMPORT-CONVERTER-CONTRACT.md §5.2). The byte ceiling is the
 * production limit and has not changed; the rest are provisional and live in one table.
 */
export const ADMISSION_BUDGET: OutputBudget = DESKTOP_DELIVERY_BUDGET

const MAX_ACCESSOR_COUNT = 4_000_000
const MAX_REPORTED_ISSUES = 20
/**
 * The JSON chunk, and the JSON the loader copies again for each extra instance of a mesh, camera or
 * light (`Object3D.copy` deep-copies `userData` from `extras`, and every instance copies its morph
 * influences). Both bound the objects the loader builds from what the schema does not model. The
 * largest catalog model's JSON is 35 KiB; provisional, like every admission ceiling.
 */
const MAX_JSON_BYTES = 4 * 1024 * 1024
const MAX_CLONED_JSON_BYTES = 4 * 1024 * 1024
/**
 * The loader deep-copies a definition's `extras` and unknown-extension payloads (bounded together,
 * per definition) into `userData` for every object it makes from it: each primitive of each instance of a mesh, each material variant
 * (up to 25), each texture slot using an image, each node using a camera or light. Those counts are
 * bounded by the ceilings, so bounding each payload bounds the copies, whatever the clone path. The
 * largest such payload in the catalog is 54 bytes.
 */
const MAX_COPIED_PAYLOAD_BYTES = 1024
// three 0.187 GLTFLoader's EXTENSIONS: it parses these; any other extension's payload goes to userData.
const LOADER_EXTENSIONS = new Set([
  'KHR_binary_glTF',
  'KHR_draco_mesh_compression',
  'KHR_lights_punctual',
  'KHR_materials_clearcoat',
  'KHR_materials_diffuse_roughness',
  'KHR_materials_dispersion',
  'KHR_materials_ior',
  'KHR_materials_sheen',
  'KHR_materials_specular',
  'KHR_materials_transmission',
  'KHR_materials_iridescence',
  'KHR_materials_anisotropy',
  'KHR_materials_unlit',
  'KHR_materials_volume',
  'KHR_texture_basisu',
  'KHR_texture_transform',
  'KHR_mesh_quantization',
  'KHR_materials_emissive_strength',
  'EXT_materials_bump',
  'EXT_texture_webp',
  'EXT_texture_avif',
  'EXT_meshopt_compression',
  'KHR_meshopt_compression',
  'EXT_mesh_gpu_instancing',
])
// The loader knows these only when `extensionsUsed` lists them; otherwise their payloads are copied.
const LOADER_EXTENSIONS_IF_USED = new Set([
  'KHR_materials_unlit',
  'KHR_draco_mesh_compression',
  'KHR_texture_transform',
  'KHR_mesh_quantization',
])
const ALLOWED_REQUIRED_EXTENSIONS = new Set(['KHR_mesh_quantization'])

// Compression that the upload preview and the storage schema cannot decode or hold (contract §5.3).
const UNSUPPORTED_COMPRESSION = {
  KHR_draco_mesh_compression: 'draco_not_supported',
  EXT_meshopt_compression: 'meshopt_not_supported',
  KHR_meshopt_compression: 'meshopt_not_supported',
  KHR_texture_basisu: 'ktx2_not_supported',
} as const

// Extensions three's GLTFLoader (0.187) implements that change what it builds in ways this check does
// not bound. It applies a node's extension whether or not `extensionsUsed` lists it.
const UNBOUNDED_EXTENSIONS: Record<string, string> = {
  EXT_mesh_gpu_instancing: 'its instance count is not bounded here',
}

const COMPONENT_BYTES = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 } as const
const TYPE_COMPONENTS = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
} as const

const FLOAT = 5126
// A skin joint costs three's loader a Matrix4 (16 doubles) and a row of the skeleton's Float32Array.
const SKIN_JOINT_LOADER_BYTES = 16 * 8 + 16 * 4

const index = z.number().int().nonnegative()
const extensions = z.record(z.string(), z.unknown()).optional()
const embedded = z.object({ uri: z.never().optional() })
const componentType = z.union([
  z.literal(5120),
  z.literal(5121),
  z.literal(5122),
  z.literal(5123),
  z.literal(5125),
  z.literal(5126),
])

const accessor = z.object({
  bufferView: index.optional(),
  byteOffset: index.default(0),
  componentType,
  normalized: z.boolean().default(false),
  count: z.number().int().positive().max(MAX_ACCESSOR_COUNT),
  type: z.enum(['SCALAR', 'VEC2', 'VEC3', 'VEC4', 'MAT2', 'MAT3', 'MAT4']),
  sparse: z
    .object({
      count: z.number().int().positive(),
      indices: z.object({
        bufferView: index,
        byteOffset: index.default(0),
        componentType: z.union([z.literal(5121), z.literal(5123), z.literal(5125)]),
      }),
      values: z.object({ bufferView: index, byteOffset: index.default(0) }),
    })
    .optional(),
})

const primitive = z.object({
  attributes: z.object({ POSITION: index }).catchall(index),
  indices: index.optional(),
  mode: z.number().int().min(0).max(6).default(4),
  material: index.optional(),
  targets: z.array(z.record(z.string(), index)).optional(),
  extensions,
})

const document = z.object({
  asset: z.object({ version: z.literal('2.0') }),
  extensionsUsed: z.array(z.string()).optional(),
  extensionsRequired: z.array(z.string()).optional(),
  buffers: z.tuple([embedded.extend({ byteLength: z.number().int().positive(), extensions })]),
  images: z
    .array(
      embedded.extend({
        bufferView: index,
        mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
        extensions,
      }),
    )
    .optional(),
  textures: z.array(z.object({ extensions })).optional(),
  materials: z.array(z.unknown()).optional(),
  meshes: z
    .array(
      z.object({
        primitives: z.array(primitive).nonempty(),
        weights: z.array(z.number()).optional(),
      }),
    )
    .nonempty(),
  scenes: z.array(z.object({ nodes: z.array(index).optional() })).optional(),
  scene: index.optional(),
  nodes: z
    .array(
      z.object({
        mesh: index.optional(),
        skin: index.optional(),
        camera: index.optional(),
        weights: z.array(z.number()).optional(),
        children: z.array(index).optional(),
      }),
    )
    .nonempty(),
  skins: z
    .array(z.object({ inverseBindMatrices: index.optional(), joints: z.array(index).nonempty() }))
    .optional(),
  animations: z
    .array(
      z.object({
        channels: z.array(
          z.object({
            sampler: index,
            target: z.object({ node: index.optional(), path: z.string().optional() }),
          }),
        ),
        samplers: z.array(z.object({ input: index, output: index })),
      }),
    )
    .optional(),
  accessors: z.array(accessor).nonempty(),
  bufferViews: z
    .array(
      z.object({
        buffer: z.literal(0),
        byteOffset: index.default(0),
        byteLength: z.number().int().positive(),
        byteStride: z.number().int().min(4).max(252).optional(),
        extensions,
      }),
    )
    .nonempty(),
})

export type GlbIssueCode =
  | 'too_small'
  | 'too_large'
  | 'bad_container'
  | 'bad_json'
  | 'schema'
  | 'buffer'
  | 'buffer_view'
  | 'accessor'
  | 'reference'
  | 'node_graph'
  | 'extension_required_unsupported'
  | 'extension_unsupported'
  | 'draco_not_supported'
  | 'meshopt_not_supported'
  | 'ktx2_not_supported'
  | 'image_header'
  | 'budget_exceeded'
  | 'json_budget'

export interface GlbIssue {
  readonly code: GlbIssueCode
  readonly detail: string
}

export interface GlbInspection {
  readonly ok: boolean
  readonly issues: readonly GlbIssue[]
  /** Present once the document parsed, even when a ceiling was exceeded. */
  readonly measured: OutputBudget | null
}

type GlbDocument = z.infer<typeof document>
type GlbAccessor = GlbDocument['accessors'][number]

/**
 * The copies three's GLTFLoader (0.187) makes beyond the declared accessors (contract §5.2.1, loader
 * allocation gate), so that the loader-array figure bounds what loading really builds:
 * - the BIN chunk, once;
 * - every bufferView it loads, whole and once each, whatever part of it an accessor uses (images
 *   and sparse index and value views included);
 * - a sparse accessor in a view whose byteStride differs from its element size, over its whole
 *   interleaved slice (the dense copy itself is already in the declared bytes);
 * - a normalized animation output, as a new Float32Array for every channel that uses it, even when
 *   channels share one accessor, over the whole slice when the output is interleaved;
 * - a Matrix4 and a row of bone matrices for every joint of every skin.
 */
function loaderCopyBytes(model: GlbDocument, used: ReadonlySet<number>, binLength: number): number {
  const strideOf = (a: GlbAccessor) => {
    const v = a.bufferView === undefined ? undefined : model.bufferViews[a.bufferView]
    const packed = TYPE_COMPONENTS[a.type] * COMPONENT_BYTES[a.componentType]
    return v?.byteStride !== undefined && v.byteStride !== packed ? v.byteStride : undefined
  }
  let copies = binLength
  const views = new Set<number>()
  for (const image of model.images ?? []) views.add(image.bufferView)
  for (const id of used) {
    const a = model.accessors[id]
    if (!a) continue
    if (a.bufferView !== undefined) views.add(a.bufferView)
    if (!a.sparse) continue
    views.add(a.sparse.indices.bufferView)
    views.add(a.sparse.values.bufferView)
    const stride = strideOf(a)
    if (stride !== undefined)
      copies += a.count * (stride - TYPE_COMPONENTS[a.type] * COMPONENT_BYTES[a.componentType])
  }
  for (const v of views) copies += model.bufferViews[v]?.byteLength ?? 0
  for (const animation of model.animations ?? [])
    for (const channel of animation.channels) {
      const output = model.accessors[animation.samplers[channel.sampler]?.output ?? -1]
      if (!output?.normalized) continue
      const stride = strideOf(output)
      const elements =
        stride === undefined
          ? output.count * TYPE_COMPONENTS[output.type]
          : (output.count * stride) / COMPONENT_BYTES[output.componentType]
      copies += elements * 4
    }
  for (const skin of model.skins ?? []) copies += skin.joints.length * SKIN_JOINT_LOADER_BYTES
  return copies
}

/**
 * What the schema below cannot see, because zod drops keys it does not know and an own `__proto__`
 * key: every extension named anywhere in the document (the loader reads them wherever they are),
 * whether any object has a `__proto__` key (the loader keeps it, as an attribute name for one), and
 * the glTF 1.0 `parameters` of an animation (the loader still resolves sampler accessors through it).
 * Iterative, so a deeply nested document cannot exhaust the stack.
 */
function scanRaw(raw: unknown) {
  const extensionNames = new Set<string>()
  let protoKey = false
  const stack: unknown[] = [raw]
  while (stack.length) {
    const v = stack.pop()
    if (Array.isArray(v)) {
      for (const x of v) if (x !== null && typeof x === 'object') stack.push(x)
      continue
    }
    if (v === null || typeof v !== 'object') continue
    for (const key of Object.keys(v)) {
      if (key === '__proto__') protoKey = true
      const x = (v as Record<string, unknown>)[key]
      if (key === 'extensions' && x !== null && typeof x === 'object' && !Array.isArray(x))
        for (const name of Object.keys(x)) extensionNames.add(name)
      if (x !== null && typeof x === 'object') stack.push(x)
    }
  }
  const animations = (raw as { animations?: unknown }).animations
  const legacyParameters =
    Array.isArray(animations) &&
    animations.some((a) => a !== null && typeof a === 'object' && 'parameters' in a)
  const cameras = (raw as { cameras?: unknown }).cameras
  return {
    extensionNames,
    protoKey,
    legacyParameters,
    // The loader builds every camera, referenced or not; each is an object like a node.
    cameras: Array.isArray(cameras) ? cameras.length : 0,
  }
}

/** Payloads above MAX_COPIED_PAYLOAD_BYTES on the definitions the loader makes several objects from. */
function oversizedPayloads(raw: Record<string, unknown>): string[] {
  const list = (v: unknown) => (Array.isArray(v) ? v : [])
  const meshes = list(raw.meshes)
  const lights = (raw.extensions as { KHR_lights_punctual?: { lights?: unknown } } | undefined)
    ?.KHR_lights_punctual?.lights
  const kinds: [string, unknown[]][] = [
    ['mesh', meshes],
    ['primitive', meshes.flatMap((m) => list((m as { primitives?: unknown })?.primitives))],
    ['material', list(raw.materials)],
    ['image', list(raw.images)],
    ['camera', list(raw.cameras)],
    ['light', list(lights)],
  ]
  const used = new Set(list(raw.extensionsUsed).filter((n): n is string => typeof n === 'string'))
  const parsed = (name: string) =>
    LOADER_EXTENSIONS.has(name) && (!LOADER_EXTENSIONS_IF_USED.has(name) || used.has(name))
  const found: string[] = []
  for (const [kind, definitions] of kinds)
    definitions.forEach((d, i) => {
      if (d === null || typeof d !== 'object') return
      const { extras, extensions } = d as { extras?: unknown; extensions?: unknown }
      // Summed per definition: every payload of it is copied into each object made from it.
      let bytes = extras === undefined ? 0 : (JSON.stringify(extras)?.length ?? 0)
      if (extensions !== null && typeof extensions === 'object')
        for (const [name, value] of Object.entries(extensions))
          if (!parsed(name)) bytes += name.length + (JSON.stringify(value)?.length ?? 0)
      if (bytes > MAX_COPIED_PAYLOAD_BYTES)
        found.push(
          `${kind} ${i} carries ${bytes} bytes of extras and unparsed extensions, above ${MAX_COPIED_PAYLOAD_BYTES}`,
        )
    })
  return found
}

/** A node's punctual light must name a light by its index: the loader also accepts "0" or [0]. */
function badLightReferences(raw: Record<string, unknown>): string[] {
  const lights = (raw.extensions as { KHR_lights_punctual?: { lights?: unknown } } | undefined)
    ?.KHR_lights_punctual?.lights
  const count = Array.isArray(lights) ? lights.length : 0
  const found: string[] = []
  ;(Array.isArray(raw.nodes) ? raw.nodes : []).forEach((node, i) => {
    const ext = (node as { extensions?: { KHR_lights_punctual?: { light?: unknown } } } | null)
      ?.extensions?.KHR_lights_punctual
    if (ext === undefined) return
    const id = ext?.light
    if (!(typeof id === 'number' && Number.isInteger(id) && id >= 0 && id < count))
      found.push(`node ${i} uses light ${JSON.stringify(id)}, which is not a light index`)
  })
  return found
}

/**
 * The JSON the loader copies again because a definition is used more than once: every node after
 * the first that uses a mesh, a camera or a punctual light gets a clone, with its extras, extensions
 * and morph data.
 */
function clonedJsonBytes(raw: Record<string, unknown>): number {
  const list = (v: unknown) => (Array.isArray(v) ? v : [])
  const lights = list(
    (raw.extensions as { KHR_lights_punctual?: { lights?: unknown } } | undefined)
      ?.KHR_lights_punctual?.lights,
  )
  const definitions = { mesh: list(raw.meshes), camera: list(raw.cameras), light: lights }
  const uses = new Map<string, number>()
  for (const node of list(raw.nodes)) {
    if (node === null || typeof node !== 'object') continue
    const n = node as Record<string, unknown>
    const light = (n.extensions as { KHR_lights_punctual?: { light?: unknown } } | undefined)
      ?.KHR_lights_punctual?.light
    for (const [kind, id] of [
      ['mesh', n.mesh],
      ['camera', n.camera],
      ['light', light],
    ] as const)
      if (typeof id === 'number') uses.set(`${kind}:${id}`, (uses.get(`${kind}:${id}`) ?? 0) + 1)
  }
  let bytes = 0
  for (const [key, count] of uses) {
    if (count < 2) continue
    const [kind, id] = key.split(':') as [keyof typeof definitions, string]
    const definition = definitions[kind][Number(id)]
    if (definition !== undefined) bytes += (count - 1) * JSON.stringify(definition).length
  }
  return bytes
}

const elementBytes = (type: keyof typeof TYPE_COMPONENTS, component: number) => {
  // Matrix columns are padded to 4 bytes (glTF 2.0, 3.6.2.4).
  if (type === 'MAT2' && component === 1) return 8
  if (type === 'MAT3' && component === 1) return 12
  if (type === 'MAT3' && component === 2) return 24
  return TYPE_COMPONENTS[type] * component
}

/**
 * Says why a binary glTF may not enter the library, without decoding anything. It checks the
 * container, that every accessor really lies inside its view and the buffer, that the node graph
 * is a forest, which extensions are required, that no compression the preview cannot decode is
 * present, and the budget's ceilings, computing decoded sizes from every accessor the file uses
 * and adding the copies three's loader makes (contract §5.2.1). It is not isolation and not a
 * fidelity check.
 */
export function inspectEmbeddedGlb(
  bytes: Uint8Array,
  budget: OutputBudget = ADMISSION_BUDGET,
): GlbInspection {
  const issues: GlbIssue[] = []
  const fail = (code: GlbIssueCode, detail: string) => {
    if (issues.length < MAX_REPORTED_ISSUES) issues.push({ code, detail })
  }
  const done = (measured: OutputBudget | null): GlbInspection => ({
    ok: issues.length === 0,
    issues,
    measured,
  })

  if (bytes.byteLength < 28) {
    fail('too_small', `${bytes.byteLength} bytes is smaller than a GLB container`)
    return done(null)
  }
  if (bytes.byteLength > budget.maxBytes) {
    fail('too_large', `${bytes.byteLength} bytes exceeds ${budget.maxBytes}`)
    return done(null)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const uint = (offset: number) => view.getUint32(offset, true)
  const jsonEnd = 20 + uint(12)
  if (
    uint(0) !== 0x46546c67 ||
    uint(4) !== 2 ||
    uint(8) !== bytes.byteLength ||
    uint(16) !== 0x4e4f534a ||
    jsonEnd % 4 ||
    jsonEnd + 8 > bytes.byteLength ||
    uint(jsonEnd + 4) !== 0x004e4942 ||
    jsonEnd + 8 + uint(jsonEnd) !== bytes.byteLength
  ) {
    fail(
      'bad_container',
      'the GLB header or chunk layout is not a single JSON and a single BIN chunk',
    )
    return done(null)
  }
  const binLength = uint(jsonEnd)
  const bin = bytes.subarray(jsonEnd + 8, jsonEnd + 8 + binLength)

  if (jsonEnd - 20 > MAX_JSON_BYTES) {
    fail('json_budget', `the JSON chunk holds ${jsonEnd - 20} bytes, above ${MAX_JSON_BYTES}`)
    return done(null)
  }
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes.subarray(20, jsonEnd)))
  } catch {
    fail('bad_json', 'the JSON chunk does not parse')
    return done(null)
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('schema', 'the JSON chunk is not an object')
    return done(null)
  }
  const unseen = scanRaw(raw)
  let cloned: number
  try {
    cloned = clonedJsonBytes(raw as Record<string, unknown>)
    for (const detail of oversizedPayloads(raw as Record<string, unknown>))
      fail('json_budget', detail)
    for (const detail of badLightReferences(raw as Record<string, unknown>))
      fail('reference', detail)
  } catch {
    cloned = Number.POSITIVE_INFINITY
  }
  if (cloned > MAX_CLONED_JSON_BYTES)
    fail(
      'json_budget',
      `meshes, cameras or lights used by several nodes make the loader copy ${cloned} bytes of JSON, above ${MAX_CLONED_JSON_BYTES}`,
    )
  if (unseen.protoKey) fail('schema', 'a key named __proto__ is not accepted')
  if (unseen.legacyParameters)
    fail('schema', 'animation parameters are glTF 1.0 and are not accepted')
  let parsed: ReturnType<typeof document.safeParse>
  try {
    parsed = document.safeParse(raw)
  } catch {
    // zod can exhaust the stack on a very long array of invalid entries.
    fail('schema', 'the document is too irregular to check')
    return done(null)
  }
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    fail('schema', `${first?.path.join('.') || 'document'}: ${first?.message}`)
    return done(null)
  }
  const model = parsed.data

  const length = model.buffers[0].byteLength
  if (length > binLength || binLength - length >= 4)
    fail('buffer', `buffer declares ${length} bytes but the BIN chunk holds ${binLength}`)
  model.bufferViews.forEach((v, i) => {
    if (v.byteOffset + v.byteLength > length)
      fail('buffer_view', `bufferView ${i} lies outside the buffer`)
  })

  // Every accessor must lie inside its view, whatever refers to it.
  for (const [i, a] of model.accessors.entries()) {
    const component = COMPONENT_BYTES[a.componentType]
    const element = elementBytes(a.type, component)
    if (a.bufferView !== undefined) {
      const v = model.bufferViews[a.bufferView]
      if (!v) {
        fail('accessor', `accessor ${i} uses bufferView ${a.bufferView}, which does not exist`)
        continue
      }
      const stride = v.byteStride ?? element
      if (stride < element) {
        fail('accessor', `accessor ${i} is wider than its view's byteStride`)
        continue
      }
      const need = a.byteOffset + (a.count - 1) * stride + element
      if (need > v.byteLength)
        fail(
          'accessor',
          `accessor ${i} needs ${need} bytes but its bufferView ${a.bufferView} holds ${v.byteLength}`,
        )
      if ((v.byteOffset + a.byteOffset) % component)
        fail('accessor', `accessor ${i} is not aligned to its component size`)
      // three's loader maps an interleaved accessor as whole strides from the start of its slice.
      const packed = TYPE_COMPONENTS[a.type] * component
      if (v.byteStride !== undefined && v.byteStride !== packed) {
        const slice = Math.floor(a.byteOffset / v.byteStride) * v.byteStride
        if (slice + a.count * v.byteStride > v.byteLength)
          fail('accessor', `accessor ${i} needs whole strides in bufferView ${a.bufferView}`)
      }
    }
    if (a.sparse) {
      const { sparse } = a
      const indices = model.bufferViews[sparse.indices.bufferView]
      const values = model.bufferViews[sparse.values.bufferView]
      if (sparse.count > a.count)
        fail('accessor', `accessor ${i} has more sparse entries than elements`)
      if (!indices || !values) {
        fail('accessor', `accessor ${i}: sparse bufferView does not exist`)
        continue
      }
      const indexBytes = sparse.count * COMPONENT_BYTES[sparse.indices.componentType]
      if (sparse.indices.byteOffset + indexBytes > indices.byteLength)
        fail('accessor', `accessor ${i}: sparse indices lie outside their bufferView`)
      if (sparse.values.byteOffset + sparse.count * element > values.byteLength)
        fail('accessor', `accessor ${i}: sparse values lie outside their bufferView`)
      if (
        (indices.byteOffset + sparse.indices.byteOffset) %
          COMPONENT_BYTES[sparse.indices.componentType] ||
        (values.byteOffset + sparse.values.byteOffset) % component
      )
        fail('accessor', `accessor ${i}: sparse indices or values are not aligned`)
    }
  }

  // References, and the set of accessors that loading will materialise (contract §5.2.1).
  const used = new Set<number>()
  const useAccessor = (id: number, what: string) => {
    if (id >= model.accessors.length)
      fail('reference', `${what} uses accessor ${id}, which does not exist`)
    else used.add(id)
  }
  // Counted per node that uses the mesh: the loader builds every instance (contract §5.2).
  const meshTriangles = model.meshes.map(() => 0)
  model.meshes.forEach((mesh, m) => {
    for (const p of mesh.primitives) {
      if (p.material !== undefined && p.material >= (model.materials?.length ?? 0))
        fail('reference', `mesh ${m} uses material ${p.material}, which does not exist`)
      for (const [name, id] of Object.entries(p.attributes)) useAccessor(id, `mesh ${m} ${name}`)
      if (p.indices !== undefined) useAccessor(p.indices, `mesh ${m} indices`)
      for (const target of p.targets ?? [])
        for (const [name, id] of Object.entries(target))
          useAccessor(id, `mesh ${m} morph target ${name}`)
      const vertices = model.accessors[p.indices ?? p.attributes.POSITION]?.count ?? 0
      if (p.mode === 4) meshTriangles[m]! += Math.floor(vertices / 3)
      else if (p.mode === 5 || p.mode === 6) meshTriangles[m]! += Math.max(vertices - 2, 0)
    }
  })
  // Morph weights, as glTF 2.0 requires: one per target, every primitive with the same targets. The
  // loader writes a mesh's or node's weights into each primitive object, so a longer list would be
  // multiplied by the primitives without appearing anywhere else in the figures.
  const morphTargets = model.meshes.map((mesh, m) => {
    const count = mesh.primitives[0]?.targets?.length ?? 0
    if (mesh.primitives.some((p) => (p.targets?.length ?? 0) !== count))
      fail('schema', `mesh ${m}: every primitive must have the same number of morph targets`)
    if (mesh.weights && mesh.weights.length !== count)
      fail('schema', `mesh ${m} has ${mesh.weights.length} weights for ${count} morph targets`)
    return count
  })
  model.nodes.forEach((node, i) => {
    if (!node.weights) return
    const count = node.mesh === undefined ? undefined : morphTargets[node.mesh]
    if (count === undefined || node.weights.length !== count)
      fail('schema', `node ${i} has ${node.weights.length} weights for its mesh's morph targets`)
  })
  model.skins?.forEach((s, i) => {
    if (s.inverseBindMatrices !== undefined) useAccessor(s.inverseBindMatrices, `skin ${i}`)
    for (const joint of s.joints)
      if (joint >= model.nodes.length)
        fail('reference', `skin ${i} uses joint ${joint}, which does not exist`)
  })
  let animationChannels = 0
  model.animations?.forEach((a, i) => {
    for (const s of a.samplers) {
      useAccessor(s.input, `animation ${i} sampler input`)
      useAccessor(s.output, `animation ${i} sampler output`)
      const input = model.accessors[s.input]
      const output = model.accessors[s.output]
      if (input && (input.componentType !== FLOAT || input.normalized || input.type !== 'SCALAR'))
        fail('accessor', `animation ${i}: a sampler input must be float scalars`)
      if (output && output.componentType !== FLOAT && !output.normalized)
        fail('accessor', `animation ${i}: a sampler output must be float or normalized`)
    }
    for (const c of a.channels) {
      // A `weights` channel becomes one track per object it can animate: the node's own object, and
      // when that is a group, each of its children (the mesh's primitives and the node's children).
      const target = c.target.node === undefined ? undefined : model.nodes[c.target.node]
      animationChannels +=
        c.target.path === 'weights' && target
          ? 1 +
            (target.mesh === undefined ? 0 : (model.meshes[target.mesh]?.primitives.length ?? 0)) +
            (target.children?.length ?? 0)
          : 1
      if (c.sampler >= a.samplers.length)
        fail('reference', `animation ${i} uses sampler ${c.sampler}, which does not exist`)
      if (c.target.node !== undefined && c.target.node >= model.nodes.length)
        fail('reference', `animation ${i} targets node ${c.target.node}, which does not exist`)
    }
  })
  let decodedAccessorBytes = 0
  for (const id of used) {
    const a = model.accessors[id]
    if (!a) continue
    // A sparse accessor is counted dense: the loader materialises it.
    decodedAccessorBytes += a.count * TYPE_COMPONENTS[a.type] * COMPONENT_BYTES[a.componentType]
  }
  const loaderArrayBytes = decodedAccessorBytes + loaderCopyBytes(model, used, binLength)

  // The node graph must be a forest.
  const nodes = model.nodes
  const parent = new Int32Array(nodes.length).fill(-1)
  let hasMesh = false
  let primitives = 0
  let triangles = 0
  nodes.forEach((node, i) => {
    if (node.mesh !== undefined) {
      const mesh = model.meshes[node.mesh]
      if (!mesh) fail('reference', `node ${i} uses mesh ${node.mesh}, which does not exist`)
      else {
        hasMesh = true
        primitives += mesh.primitives.length
        triangles += meshTriangles[node.mesh]!
      }
    }
    if (node.skin !== undefined && node.skin >= (model.skins?.length ?? 0))
      fail('reference', `node ${i} uses skin ${node.skin}, which does not exist`)
    for (const child of node.children ?? []) {
      if (child >= nodes.length)
        fail('node_graph', `node ${i} has child ${child}, which does not exist`)
      else if (parent[child] !== -1) fail('node_graph', `node ${child} has more than one parent`)
      else parent[child] = i
    }
  })
  if (!hasMesh) fail('reference', 'no node uses a mesh')
  const state = new Uint8Array(nodes.length)
  for (let start = 0; start < nodes.length; start++) {
    const path: number[] = []
    let at = start
    while (at !== -1 && state[at] === 0) {
      state[at] = 1
      path.push(at)
      at = parent[at] as number
    }
    if (at !== -1 && state[at] === 1)
      fail('node_graph', `the node graph has a cycle through node ${at}`)
    for (const n of path) state[n] = 2
  }

  // Scenes: the loader builds every scene and deep-clones a root it has already placed (one listed
  // twice, or one that is another node's child), so each node may be a root once, and only if it has
  // no parent. Each scene is an object too, so scenes count as nodes.
  const rooted = new Uint8Array(nodes.length)
  model.scenes?.forEach((scene, i) => {
    for (const n of scene.nodes ?? []) {
      if (n >= nodes.length) fail('reference', `scene ${i} uses node ${n}, which does not exist`)
      else if (parent[n] !== -1)
        fail('node_graph', `scene ${i} lists node ${n}, which has a parent`)
      else if (rooted[n]) fail('node_graph', `node ${n} is a scene root more than once`)
      else rooted[n] = 1
    }
  })
  if (model.scene !== undefined && model.scene >= (model.scenes?.length ?? 0))
    fail('reference', `the default scene ${model.scene} does not exist`)

  // Extensions: what may be required, and compression that nothing here can decode.
  // Names come from the raw document, so an extension the schema does not model is still seen.
  const names = new Set<string>([
    ...(model.extensionsUsed ?? []),
    ...(model.extensionsRequired ?? []),
    ...unseen.extensionNames,
  ])
  for (const [name, code] of Object.entries(UNSUPPORTED_COMPRESSION))
    if (names.has(name)) fail(code, `${name} is not accepted for new items`)
  for (const [name, why] of Object.entries(UNBOUNDED_EXTENSIONS))
    if (names.has(name)) fail('extension_unsupported', `${name} is not accepted: ${why}`)
  for (const name of model.extensionsRequired ?? [])
    if (!ALLOWED_REQUIRED_EXTENSIONS.has(name) && !(name in UNSUPPORTED_COMPRESSION))
      fail('extension_required_unsupported', `${name} is required but not supported`)

  // Images: dimensions from the header only.
  let maxSide = 0
  let pixels = 0
  let decodedTextureBytes = 0
  for (const [i, image] of (model.images ?? []).entries()) {
    const v = model.bufferViews[image.bufferView]
    if (!v) {
      fail('image_header', `image ${i} uses bufferView ${image.bufferView}, which does not exist`)
      continue
    }
    if (v.byteOffset + v.byteLength > bin.byteLength) continue
    const size = imageSize(
      image.mimeType as ImageMime,
      bin.subarray(v.byteOffset, v.byteOffset + v.byteLength),
    )
    if (!size) {
      fail('image_header', `image ${i} has no readable ${image.mimeType} header`)
      continue
    }
    maxSide = Math.max(maxSide, size.width, size.height)
    pixels += size.width * size.height
    decodedTextureBytes += Math.ceil((size.width * size.height * 4 * 4) / 3)
  }

  const measured: OutputBudget = {
    maxBytes: bytes.byteLength,
    maxTriangles: triangles,
    maxNodes: nodes.length + (model.scenes?.length ?? 0) + unseen.cameras,
    maxPrimitives: primitives,
    maxMaterials: model.materials?.length ?? 0,
    maxImageSidePx: maxSide,
    maxTotalImagePixels: pixels,
    maxDecodedTextureBytes: decodedTextureBytes,
    maxDecodedAccessorBytes: decodedAccessorBytes,
    maxAnimationChannels: animationChannels,
    maxLoaderArrayBytes: loaderArrayBytes,
  }
  for (const e of exceededBudgets(budget, measured))
    fail('budget_exceeded', `${e.dimension}: ${e.measured} > ${e.allowed}`)
  return done(measured)
}

// Check both before the browser resolves any resources and when publishing to the shared library.
export function isEmbeddedItemGlb(bytes: Uint8Array): boolean {
  return inspectEmbeddedGlb(bytes).ok
}

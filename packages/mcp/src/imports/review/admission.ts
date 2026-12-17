import {
  ADMISSION_BUDGET,
  type GlbIssue,
  type GlbIssueCode,
  inspectEmbeddedGlb,
} from '@pascal-app/core'
import {
  DESKTOP_DELIVERY_BUDGET,
  type FailureCode,
  MASTER_BUDGET,
  MOBILE_DELIVERY_BUDGET,
  type OutputBudget,
  type OutputFile,
} from '@pascal-app/core/import-contract'
import { IMPORT_LIMITS } from '../contract'

/** The outputs that are models. Every one is admitted before its job reaches review. */
export const MODEL_ROLES = ['master', 'delivery-desktop', 'delivery-mobile'] as const
export type ModelRole = (typeof MODEL_ROLES)[number]
export const isModelRole = (role: OutputFile['role']): role is ModelRole =>
  (MODEL_ROLES as readonly string[]).includes(role)

export const GLB_MEDIA_TYPE = 'model/gltf-binary'

const TIER: Record<ModelRole, OutputBudget> = {
  master: MASTER_BUDGET,
  'delivery-desktop': DESKTOP_DELIVERY_BUDGET,
  'delivery-mobile': MOBILE_DELIVERY_BUDGET,
}

const tighter = (a: OutputBudget, b: OutputBudget): OutputBudget =>
  Object.fromEntries(
    (Object.keys(a) as (keyof OutputBudget)[]).map((k) => [k, Math.min(a[k], b[k])]),
  ) as OutputBudget

/**
 * The ceilings a model output is admitted under: its tier's (contract §5.2), never more bytes
 * than the production limit, and for the output publication would list, the library's own
 * admission budget too.
 */
export function admissionBudget(role: ModelRole, publishes: boolean): OutputBudget {
  const budget = tighter(TIER[role], { ...TIER[role], maxBytes: IMPORT_LIMITS.maxFileBytes })
  return publishes ? tighter(budget, ADMISSION_BUDGET) : budget
}

type Vec3 = [number, number, number]
/** Axis-aligned bounds in the model's own frame, metres, Y up (contract §6.1 `normalizedTo`). */
export interface Bounds {
  min: Vec3
  max: Vec3
}

export interface ModelOutput {
  /** Below the attempt's `output/`. */
  path: string
  role: ModelRole
  mediaType: string
  data: Uint8Array
  sha256: string
}

export interface AdmittedModel {
  path: string
  role: ModelRole
  bytes: number
  sha256: string
  /** True for the one output publication lists: the delivery file, else the master. */
  publishes: boolean
  measured: OutputBudget
  bounds: Bounds
}

export type Refusal = { code: FailureCode; detail: string }

const BUDGET_ISSUES: ReadonlySet<GlbIssueCode> = new Set([
  'too_large',
  'budget_exceeded',
  'json_budget',
])
const DECODER_ISSUES: ReadonlySet<GlbIssueCode> = new Set([
  'draco_not_supported',
  'meshopt_not_supported',
  'ktx2_not_supported',
])

/**
 * The contract's code for a refused GLB: a broken file is `converter_output_invalid`, one that
 * needs a decoder the viewer does not have is `capability_unsupported` (§5.3), and one that only
 * exceeds a ceiling is `resource_budget_exceeded` (§8).
 */
function refusalCode(issues: readonly GlbIssue[]): FailureCode {
  if (issues.some((i) => !BUDGET_ISSUES.has(i.code) && !DECODER_ISSUES.has(i.code)))
    return 'converter_output_invalid'
  if (issues.some((i) => DECODER_ISSUES.has(i.code))) return 'capability_unsupported'
  return 'resource_budget_exceeded'
}

/**
 * Admits an attempt's model outputs with core's hardened GLB check: one master and at most one
 * delivery file, each a self-contained GLB within its ceilings, with bounds a library item can be
 * sized from. The first output refused refuses them all.
 */
export function admitModels(
  models: readonly ModelOutput[],
): { ok: true; models: AdmittedModel[] } | ({ ok: false } & Refusal) {
  const masters = models.filter((m) => m.role === 'master').length
  const deliveries = models.length - masters
  if (masters !== 1 || deliveries > 1)
    return {
      ok: false,
      code: 'converter_output_invalid',
      detail: `an attempt produces one master and at most one delivery file; this one listed ${masters} master(s) and ${deliveries} delivery file(s)`,
    }
  const admitted: AdmittedModel[] = []
  for (const model of models) {
    const one = admitModel(model, deliveries ? model.role !== 'master' : true)
    if (!one.ok) return one
    admitted.push(one.model)
  }
  return { ok: true, models: admitted }
}

/**
 * Admits one model output: a self-contained GLB within its ceilings (`admissionBudget`), with
 * bounds a library item can be sized from. Publication checks its file again with this.
 */
export function admitModel(
  model: ModelOutput,
  publishes: boolean,
): { ok: true; model: AdmittedModel } | ({ ok: false } & Refusal) {
  const label = `output ${model.path} (${model.role})`
  if (model.mediaType !== GLB_MEDIA_TYPE)
    return {
      ok: false,
      code: 'converter_output_invalid',
      detail: `${label} is ${JSON.stringify(model.mediaType)}, not ${GLB_MEDIA_TYPE}`,
    }
  const inspection = inspectEmbeddedGlb(model.data, admissionBudget(model.role, publishes))
  if (!inspection.ok || !inspection.measured)
    return {
      ok: false,
      code: refusalCode(inspection.issues),
      detail: `${label}: ${inspection.issues.map((i) => `${i.code}: ${i.detail}`).join('; ')}`,
    }
  const bounds = glbBounds(model.data)
  if (typeof bounds === 'string')
    return { ok: false, code: 'converter_output_invalid', detail: `${label}: ${bounds}` }
  return {
    ok: true,
    model: {
      path: model.path,
      role: model.role,
      bytes: model.data.byteLength,
      sha256: model.sha256,
      publishes,
      measured: inspection.measured,
      bounds,
    },
  }
}

// ---------------------------------------------------------------- bounds

type Json = Record<string, unknown>
type Mat4 = number[]

const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
/** three's GLTFLoader scales a normalized POSITION's min and max by these (KHR_mesh_quantization). */
const NORMALIZED_SCALE: Record<number, number> = {
  5120: 1 / 127,
  5121: 1 / 255,
  5122: 1 / 32767,
  5123: 1 / 65535,
}

const isNumbers = (value: unknown, length: number): value is number[] =>
  Array.isArray(value) &&
  value.length === length &&
  value.every((n) => typeof n === 'number' && Number.isFinite(n))

const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : [])

function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16)
  for (let column = 0; column < 4; column++)
    for (let row = 0; row < 4; row++) {
      let sum = 0
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row]! * b[column * 4 + k]!
      out[column * 4 + row] = sum
    }
  return out
}

/** A node's local matrix, column-major: `matrix`, else translation × rotation × scale. */
function localMatrix(node: Json): Mat4 {
  if (isNumbers(node.matrix, 16)) return node.matrix
  const [px, py, pz] = (isNumbers(node.translation, 3) ? node.translation : [0, 0, 0]) as Vec3
  const rotation = isNumbers(node.rotation, 4) ? node.rotation : [0, 0, 0, 1]
  const [x, y, z, w] = rotation as [number, number, number, number]
  const [sx, sy, sz] = (isNumbers(node.scale, 3) ? node.scale : [1, 1, 1]) as Vec3
  const [x2, y2, z2] = [x + x, y + y, z + z]
  const [xx, xy, xz] = [x * x2, x * y2, x * z2]
  const [yy, yz, zz] = [y * y2, y * z2, z * z2]
  const [wx, wy, wz] = [w * x2, w * y2, w * z2]
  // biome-ignore format: one column of the matrix per line
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    px, py, pz, 1,
  ]
}

/**
 * The model's bounds as three computes them without `precise`: each POSITION accessor's declared
 * `min` and `max` (scaled when normalized, widened by its morph targets), carried through every
 * node's world matrix from the default scene. A rotated part can make the box a little larger
 * than the editor's vertex-precise one. Returns why there are none, for a file admission passed
 * (so its container and JSON are sound) but that a library item could not be sized from.
 */
export function glbBounds(data: Uint8Array): Bounds | string {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const json = JSON.parse(
    new TextDecoder().decode(data.subarray(20, 20 + view.getUint32(12, true))),
  )
  const nodes = list(json.nodes)
  const meshes = list(json.meshes)
  const accessors = list(json.accessors)
  const scene = list(json.scenes)[typeof json.scene === 'number' ? json.scene : 0]
  if (!scene) return 'the model has no scene to show'

  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  const corners = (world: Mat4, low: number[], high: number[]) => {
    for (let i = 0; i < 8; i++) {
      const p = [i & 1 ? high[0]! : low[0]!, i & 2 ? high[1]! : low[1]!, i & 4 ? high[2]! : low[2]!]
      for (let axis = 0; axis < 3; axis++) {
        const value =
          world[axis]! * p[0]! +
          world[4 + axis]! * p[1]! +
          world[8 + axis]! * p[2]! +
          world[12 + axis]!
        min[axis] = Math.min(min[axis]!, value)
        max[axis] = Math.max(max[axis]!, value)
      }
    }
  }
  const declared = (index: unknown): { low: number[]; high: number[] } | string | null => {
    const accessor = typeof index === 'number' ? accessors[index] : undefined
    if (!accessor) return null
    if (!isNumbers(accessor.min, 3) || !isNumbers(accessor.max, 3))
      return `POSITION accessor ${index} has no min and max (glTF 2.0 requires them)`
    const scale =
      accessor.normalized === true ? (NORMALIZED_SCALE[accessor.componentType as number] ?? 1) : 1
    return { low: accessor.min.map((n) => n * scale), high: accessor.max.map((n) => n * scale) }
  }

  const stack: { index: unknown; world: Mat4 }[] = list(scene.nodes).map((index) => ({
    index,
    world: IDENTITY,
  }))
  let visited = 0
  while (stack.length) {
    const { index, world: parent } = stack.pop()!
    const node = typeof index === 'number' ? nodes[index] : undefined
    if (!node) continue
    if (++visited > nodes.length) return 'the scene reaches a node more than once'
    const world = multiply(parent, localMatrix(node))
    const mesh = typeof node.mesh === 'number' ? meshes[node.mesh] : undefined
    for (const primitive of list(mesh?.primitives)) {
      const position = declared((primitive.attributes as Json | undefined)?.POSITION)
      if (typeof position === 'string') return position
      if (!position) continue
      const reach = [0, 0, 0]
      for (const target of list(primitive.targets)) {
        const moved = declared(target.POSITION)
        if (typeof moved === 'string') return moved
        if (moved)
          for (let axis = 0; axis < 3; axis++)
            reach[axis] = Math.max(
              reach[axis]!,
              Math.abs(moved.low[axis]!),
              Math.abs(moved.high[axis]!),
            )
      }
      corners(
        world,
        position.low.map((n, axis) => n - reach[axis]!),
        position.high.map((n, axis) => n + reach[axis]!),
      )
    }
    for (const child of list(node.children)) stack.push({ index: child, world })
  }
  if (!min.every(Number.isFinite) || !max.every(Number.isFinite))
    return 'the default scene holds no geometry with bounds'
  const size = max.map((n, axis) => n - min[axis]!)
  if (size.some((n) => !(n > 0)))
    return `the model is flat or empty: its bounds are ${size.map((n) => n.toPrecision(3)).join(' × ')} m`
  return { min, max }
}

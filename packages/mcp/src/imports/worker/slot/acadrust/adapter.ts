/**
 * The acadrust adapter of the model import converter contract (v1.0), for `.dwg` and `.dxf`, run
 * inside the import worker. The worker's PID 1 starts it with a fixed argument vector from the
 * image's route table (`../routes.json`) and an allowlisted environment naming the request, the
 * read-only input root and the attempt root.
 *
 * It checks the request and the input in the order the contract's §4 gives, detects the format
 * from the file's own bytes, resolves the profile, runs the `acadrust-import` CLI once with a
 * fixed argument vector (`tools/import-worker/acadrust`), and writes `result.json` last,
 * atomically, from what the CLI printed. An expected failure is a failed result and exit 0;
 * anything else is an exception and a non-zero exit, which the supervisor records as
 * `converter_crashed` with the logs.
 *
 * It imports only Node built-ins and `../protocol`, so the image bundles it into one file. The
 * numbers it shares with `@pascal-app/core/import-contract` are copied, and its test checks each
 * against core. It is not a sandbox: the worker container is.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { MAX_REQUEST_BYTES, readSmallFile, writeJsonAtomically } from '../protocol'

const MiB = 1024 * 1024
export const CONTRACT_VERSION = '1.0'
const MAX_MANIFEST_ENTRIES = 4096
/** Contract §5.1, checked on the manifest before any parsing. */
const SOURCE_LIMITS = { maxBytesPerFile: 64 * MiB, maxBytesPerBundle: 128 * MiB, maxFiles: 64 }
/** Contract §5.3: the finest tessellation a custom profile may ask for. */
const MIN_LINEAR_DEFLECTION_MM = 0.005
/** The CLI prints one JSON line; anything longer is not an outcome. */
const MAX_CLI_STDOUT_BYTES = MiB
const MAX_DETAIL_CHARS = 4000
export const OUTPUT_NAME = 'model.glb'

export const BUDGET_KEYS = [
  'maxBytes',
  'maxTriangles',
  'maxNodes',
  'maxPrimitives',
  'maxMaterials',
  'maxImageSidePx',
  'maxTotalImagePixels',
  'maxDecodedTextureBytes',
  'maxDecodedAccessorBytes',
  'maxAnimationChannels',
  'maxLoaderArrayBytes',
] as const
export type BudgetKey = (typeof BUDGET_KEYS)[number]
export type Budget = Record<BudgetKey, number>

/** Core's `MASTER_BUDGET`, `DESKTOP_DELIVERY_BUDGET` and `MOBILE_DELIVERY_BUDGET` (§5.2). */
export const MASTER_BUDGET: Budget = {
  maxBytes: 64 * MiB,
  maxTriangles: 2_750_000,
  maxNodes: 20_000,
  maxPrimitives: 5_000,
  maxMaterials: 256,
  maxImageSidePx: 4096,
  maxTotalImagePixels: 50_331_648,
  maxDecodedTextureBytes: 256 * MiB,
  maxDecodedAccessorBytes: 256 * MiB,
  maxAnimationChannels: 40_000,
  maxLoaderArrayBytes: 256 * MiB,
}
const DELIVERY_BUDGETS: Record<'desktop' | 'mobile', Budget> = {
  desktop: {
    maxBytes: 16 * MiB,
    maxTriangles: 300_000,
    maxNodes: 5_000,
    maxPrimitives: 1_000,
    maxMaterials: 64,
    maxImageSidePx: 2048,
    maxTotalImagePixels: 16_777_216,
    maxDecodedTextureBytes: 128 * MiB,
    maxDecodedAccessorBytes: 64 * MiB,
    maxAnimationChannels: 10_000,
    maxLoaderArrayBytes: 64 * MiB,
  },
  mobile: {
    maxBytes: 8 * MiB,
    maxTriangles: 100_000,
    maxNodes: 2_000,
    maxPrimitives: 200,
    maxMaterials: 32,
    maxImageSidePx: 1024,
    maxTotalImagePixels: 4_194_304,
    maxDecodedTextureBytes: 32 * MiB,
    maxDecodedAccessorBytes: 24 * MiB,
    maxAnimationChannels: 4_000,
    maxLoaderArrayBytes: 24 * MiB,
  },
}

interface Tessellation {
  linearDeflectionMm: number
  angularDeflectionDeg: number
}
export interface ResolvedProfile {
  id: string
  master: { budget: Budget; tessellation: Tessellation }
  delivery?: { tier: 'desktop' | 'mobile'; budget: Budget; tessellation: Tessellation }
  compression: 'none' | 'quantize'
  reduction: 'forbidden' | 'allowed-and-reported'
}

const FINE: Tessellation = { linearDeflectionMm: 0.01, angularDeflectionDeg: 5 }
/** Core's named profiles (`resolveProfile`), §5.3. */
export const NAMED_PROFILES: Record<string, ResolvedProfile> = {
  'preserve-detail': {
    id: 'preserve-detail',
    master: { budget: MASTER_BUDGET, tessellation: FINE },
    compression: 'none',
    reduction: 'forbidden',
  },
  balanced: {
    id: 'balanced',
    master: { budget: MASTER_BUDGET, tessellation: FINE },
    delivery: {
      tier: 'desktop',
      budget: DELIVERY_BUDGETS.desktop,
      tessellation: { linearDeflectionMm: 0.1, angularDeflectionDeg: 20 },
    },
    compression: 'quantize',
    reduction: 'allowed-and-reported',
  },
  'lightweight-mobile': {
    id: 'lightweight-mobile',
    master: { budget: MASTER_BUDGET, tessellation: FINE },
    delivery: {
      tier: 'mobile',
      budget: DELIVERY_BUDGETS.mobile,
      tessellation: { linearDeflectionMm: 1, angularDeflectionDeg: 30 },
    },
    compression: 'quantize',
    reduction: 'allowed-and-reported',
  },
}

/** Kinds acadrust writes as faces; a dropped fill of one of them is lost geometry. */
const SURFACE_KINDS = new Set([
  'Solid3D',
  'Region',
  'Body',
  'Surface',
  'Mesh',
  'PolyfaceMesh',
  'PolygonMesh',
  'Face3D',
])
const UNITS = new Set(['mm', 'cm', 'm', 'in', 'ft'])

export type FailureCode =
  | 'contract_version_unsupported'
  | 'request_invalid'
  | 'manifest_mismatch'
  | 'source_budget_exceeded'
  | 'unsupported_format'
  | 'capability_unsupported'
  | 'converter_crashed'
  | 'converter_output_invalid'
  | 'resource_budget_exceeded'
  | 'resource_limit_exceeded'
  | 'internal_error'

/** An expected failure, with its contract code (§8). */
export class Failure extends Error {
  readonly detail: string
  constructor(
    readonly code: FailureCode,
    detail: string,
  ) {
    super(detail)
    this.detail =
      detail.length > MAX_DETAIL_CHARS ? `${detail.slice(0, MAX_DETAIL_CHARS)} [cut]` : detail
  }
}

// ---------------------------------------------------------------- the request

type Json = Record<string, unknown>
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0
const IDENTIFIER = /^[A-Za-z0-9_-]{1,64}$/
const SHA256 = /^[0-9a-f]{64}$/

export interface ManifestEntry {
  path: string
  role: 'primary' | 'dependency'
  bytes: number
  sha256: string
}
export interface Request {
  jobId: string
  attemptId: string
  applicationGitSha: string
  manifest: { manifestVersion: 1; entries: ManifestEntry[]; manifestSha256: string }
  route: string
  profile: unknown
  options: Json
}

/** The fields this adapter uses, checked; the supervisor validated the whole request already. */
export function parseRequest(value: unknown): Request {
  if (!isRecord(value)) throw new Failure('request_invalid', 'request.json is not an object')
  const version = value.contractVersion
  if (typeof version !== 'string' || version.split('.')[0] !== CONTRACT_VERSION.split('.')[0])
    throw new Failure(
      'contract_version_unsupported',
      `contract ${JSON.stringify(version)} is not 1.x`,
    )
  const { jobId, attemptId, applicationGitSha, manifest, route, profile } = value
  const options = value.options ?? {}
  if (typeof jobId !== 'string' || !IDENTIFIER.test(jobId))
    throw new Failure('request_invalid', 'jobId is not an identifier')
  if (typeof attemptId !== 'string' || !IDENTIFIER.test(attemptId))
    throw new Failure('request_invalid', 'attemptId is not an identifier')
  if (typeof applicationGitSha !== 'string' || !/^[0-9a-f]{40}$/.test(applicationGitSha))
    throw new Failure('request_invalid', 'applicationGitSha is not a Git SHA')
  if (route !== 'auto' && route !== 'acadrust')
    throw new Failure('request_invalid', `route ${JSON.stringify(route)} is not this adapter's`)
  if (!isRecord(options)) throw new Failure('request_invalid', 'options is not an object')
  if (
    !isRecord(manifest) ||
    manifest.manifestVersion !== 1 ||
    !Array.isArray(manifest.entries) ||
    typeof manifest.manifestSha256 !== 'string' ||
    !SHA256.test(manifest.manifestSha256)
  )
    throw new Failure('request_invalid', 'the manifest is malformed')
  if (manifest.entries.length > MAX_MANIFEST_ENTRIES)
    throw new Failure('manifest_mismatch', `the manifest has ${manifest.entries.length} entries`)
  for (const e of manifest.entries as unknown[]) {
    if (
      !isRecord(e) ||
      typeof e.path !== 'string' ||
      (e.role !== 'primary' && e.role !== 'dependency') ||
      !Number.isSafeInteger(e.bytes) ||
      (e.bytes as number) < 0 ||
      typeof e.sha256 !== 'string' ||
      !SHA256.test(e.sha256)
    )
      throw new Failure('request_invalid', 'a manifest entry is malformed')
    // The supervisor already refused unsafe paths; this keeps the join below inside the root.
    if (e.path.split('/').some((part) => part === '' || part === '.' || part === '..'))
      throw new Failure('request_invalid', 'a manifest path is not a relative path')
  }
  return {
    jobId,
    attemptId,
    applicationGitSha,
    manifest: manifest as Request['manifest'],
    route,
    profile,
    options,
  }
}

/** RFC 8785 for what a manifest holds: strings, integers, arrays and objects (core's canonicalJson). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('canonicalJson: only safe integers')
    return String(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isRecord(value)) {
    // UTF-16 code unit order, which is what JavaScript's default sort compares.
    const keys = Object.keys(value).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  throw new Error(`canonicalJson: unsupported ${typeof value}`)
}

const sha256Hex = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

export const manifestSha256 = (manifest: Request['manifest']) =>
  sha256Hex(
    canonicalJson({
      manifestVersion: manifest.manifestVersion,
      entries: manifest.entries.map(({ path, role, bytes, sha256 }) => ({
        path,
        role,
        bytes,
        sha256,
      })),
    }),
  )

/** Size and SHA-256 of a regular file, read through a descriptor that does not follow links. */
export function hashFile(path: string): { bytes: number; sha256: string } | null {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return null
  }
  try {
    if (!fstatSync(fd).isFile()) return null
    const hash = createHash('sha256')
    const chunk = Buffer.alloc(MiB)
    let bytes = 0
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null)
      if (n === 0) break
      hash.update(chunk.subarray(0, n))
      bytes += n
    }
    return { bytes, sha256: hash.digest('hex') }
  } finally {
    closeSync(fd)
  }
}

/** Every regular file under `root`, relative and forward-slash; a link or anything else fails. */
function inputFiles(root: string, limit: number): Set<string> {
  const found = new Set<string>()
  const pending = ['']
  while (pending.length) {
    const relative = pending.pop()!
    for (const name of readdirSync(join(root, relative))) {
      const path = relative ? `${relative}/${name}` : name
      const stats = lstatSync(join(root, path))
      if (stats.isDirectory()) pending.push(path)
      else if (stats.isFile()) found.add(path)
      else throw new Failure('manifest_mismatch', `the input holds a link or special file: ${path}`)
      if (found.size + pending.length > limit)
        throw new Failure('manifest_mismatch', 'the input holds more files than the manifest')
    }
  }
  return found
}

/**
 * Contract §4, in its order: the manifest's own hash; exactly the manifest's files in the input;
 * every size and hash; the source ceilings. Returns the primary entry.
 */
export function verifyInput(request: Request, inputRoot: string): ManifestEntry {
  const { manifest } = request
  if (manifestSha256(manifest) !== manifest.manifestSha256)
    throw new Failure('manifest_mismatch', 'the manifest hash does not match its entries')
  const expected = new Set(manifest.entries.map((e) => e.path))
  const present = inputFiles(inputRoot, expected.size)
  const extra = [...present].filter((p) => !expected.has(p))
  const missing = [...expected].filter((p) => !present.has(p))
  if (extra.length || missing.length)
    throw new Failure(
      'manifest_mismatch',
      `the input differs from the manifest: ${extra.length} extra, ${missing.length} missing`,
    )
  for (const entry of manifest.entries) {
    const actual = hashFile(join(inputRoot, entry.path))
    if (!actual || actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256)
      throw new Failure('manifest_mismatch', `${entry.path} does not match its manifest entry`)
  }
  const over: string[] = []
  if (manifest.entries.length > SOURCE_LIMITS.maxFiles)
    over.push(`files: ${manifest.entries.length} > ${SOURCE_LIMITS.maxFiles}`)
  const total = manifest.entries.reduce((sum, e) => sum + e.bytes, 0)
  if (total > SOURCE_LIMITS.maxBytesPerBundle)
    over.push(`bundleBytes: ${total} > ${SOURCE_LIMITS.maxBytesPerBundle}`)
  for (const e of manifest.entries)
    if (e.bytes > SOURCE_LIMITS.maxBytesPerFile)
      over.push(`fileBytes: ${e.bytes} > ${SOURCE_LIMITS.maxBytesPerFile}`)
  if (over.length) throw new Failure('source_budget_exceeded', over.join('; '))
  const primaries = manifest.entries.filter((e) => e.role === 'primary')
  if (primaries.length !== 1)
    throw new Failure('manifest_mismatch', 'the manifest has no single primary entry')
  return primaries[0]!
}

/**
 * The format from the file's first bytes, never from its name: a DWG starts with its version
 * (`AC1015`), a binary DXF with its sentinel, a text DXF with a group code 0 or 999.
 */
export function detectFormat(head: Buffer): 'dwg' | 'dxf' | 'unknown' {
  const ascii = head.subarray(0, 32).toString('latin1')
  if (/^AC(\d{4}|1\.40|1\.50|2\.10)/.test(ascii)) return 'dwg'
  if (ascii.startsWith('AutoCAD Binary DXF\r\n\x1a\x00')) return 'dxf'
  const text = head.toString('latin1').replace(/^\xef\xbb\xbf/, '')
  if (/^\s*(0\s*\r?\n\s*SECTION\s*\r?\n|999\s*\r?\n)/.test(text)) return 'dxf'
  return 'unknown'
}

function readHead(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const head = Buffer.alloc(4096)
    const n = readSync(fd, head, 0, head.length, 0)
    return head.subarray(0, n)
  } finally {
    closeSync(fd)
  }
}

function parseBudget(value: unknown, ceilings: Budget, label: string): Budget {
  if (!isRecord(value)) throw new Failure('request_invalid', `${label} is not a budget`)
  const budget = {} as Budget
  for (const key of BUDGET_KEYS) {
    const n = value[key]
    if (!isCount(n) || n > ceilings[key])
      throw new Failure('request_invalid', `${label}.${key} is not a count within ${ceilings[key]}`)
    budget[key] = n
  }
  if (Object.keys(value).length !== BUDGET_KEYS.length)
    throw new Failure('request_invalid', `${label} has keys the contract does not define`)
  return budget
}

/** The exact numbers the report echoes: a named profile's, or a custom one's checked (§5.3). */
export function resolveProfile(selection: unknown): ResolvedProfile {
  if (typeof selection === 'string') {
    const named = NAMED_PROFILES[selection]
    if (!named)
      throw new Failure('request_invalid', `profile ${JSON.stringify(selection)} is not known`)
    return named
  }
  if (!isRecord(selection) || selection.id !== 'custom')
    throw new Failure('request_invalid', 'the profile is neither named nor custom')
  const t = selection.tessellation
  if (
    !isRecord(t) ||
    typeof t.linearDeflectionMm !== 'number' ||
    !Number.isFinite(t.linearDeflectionMm) ||
    t.linearDeflectionMm < MIN_LINEAR_DEFLECTION_MM ||
    typeof t.angularDeflectionDeg !== 'number' ||
    !(t.angularDeflectionDeg > 0 && t.angularDeflectionDeg <= 90)
  )
    throw new Failure('request_invalid', 'the custom tessellation is outside the contract')
  const tessellation = {
    linearDeflectionMm: t.linearDeflectionMm,
    angularDeflectionDeg: t.angularDeflectionDeg,
  }
  const master = parseBudget(selection.master, MASTER_BUDGET, 'master')
  if (selection.compression !== 'none' && selection.compression !== 'quantize')
    throw new Failure('request_invalid', 'compression is not none or quantize')
  if (selection.reduction !== 'forbidden' && selection.reduction !== 'allowed-and-reported')
    throw new Failure('request_invalid', 'reduction is not forbidden or allowed-and-reported')
  const resolved: ResolvedProfile = {
    id: 'custom',
    master: { budget: master, tessellation },
    compression: selection.compression,
    reduction: selection.reduction,
  }
  const d = selection.delivery
  if (d !== undefined) {
    if (!isRecord(d) || (d.tier !== 'desktop' && d.tier !== 'mobile'))
      throw new Failure('request_invalid', 'delivery.tier is not desktop or mobile')
    resolved.delivery = {
      tier: d.tier,
      budget: parseBudget(d.budget, DELIVERY_BUDGETS[d.tier], 'delivery.budget'),
      tessellation,
    }
  }
  return resolved
}

/** The options this route takes; one it does not offer is refused, never ignored. */
export function routeOptions(options: Json): { units: string | null } {
  if (options.hiddenObjects !== undefined)
    throw new Failure('capability_unsupported', 'hiddenObjects is a Blender option')
  if (options.hierarchy !== undefined && options.hierarchy !== 'by-entity')
    throw new Failure(
      'capability_unsupported',
      `hierarchy ${JSON.stringify(options.hierarchy)}: this route writes one node per top-level entity (by-entity)`,
    )
  const units = options.sourceUnits
  if (units !== undefined && (typeof units !== 'string' || !UNITS.has(units)))
    throw new Failure('request_invalid', 'sourceUnits is not mm, cm, m, in or ft')
  return { units: (units as string | undefined) ?? null }
}

// ---------------------------------------------------------------- the CLI

export interface CliInvocation {
  cli: string
  input: string
  output: string
  format: 'dwg' | 'dxf'
  linearDeflectionMm: number
  units: string | null
  budget: Budget
}

/** A fixed argument vector: the flags are this adapter's, the values validated request fields. */
export function cliArguments(run: CliInvocation): string[] {
  const args = ['--input', run.input, '--output', run.output, '--format', run.format]
  args.push('--linear-deflection-mm', String(run.linearDeflectionMm))
  if (run.units) args.push('--units', run.units)
  for (const key of BUDGET_KEYS) args.push(`--${key}`, String(run.budget[key]))
  return args
}

/** What the CLI printed (`tools/import-worker/acadrust/src/main.rs`), read loosely. */
export interface CliOutcome {
  outcome: string
  detail?: string
  tool?: { acadrust?: string; cli?: string }
  drawing?: { version?: string; recoveredErrors?: number; skippedSourceRecords?: number }
  units?: {
    insunits: number
    name: string
    metresPerUnit: number
    evidence: 'file-header' | 'override' | 'assumed'
    basePoint: [number, number, number]
  }
  coverage?: { kind: string; count: number; accounting: string }[]
  dropped?: { kind: string; reason: string; fills: number; triangles: number }[]
  skipped?: { kind: string; reason: string; count: number }[]
  xrefs?: { block: string; path: string }[]
  degenerateTriangles?: number
  parts?: number
  measured?: Budget
  exceeded?: { dimension: BudgetKey; measured: number; allowed: number }[]
  writeError?: string
}

export function parseCliOutcome(stdout: string): CliOutcome | null {
  try {
    const value = JSON.parse(stdout.trim().split('\n').at(-1) ?? '')
    return isRecord(value) && typeof value.outcome === 'string'
      ? (value as unknown as CliOutcome)
      : null
  } catch {
    return null
  }
}

export interface CliRun {
  code: number | null
  signal: string | null
  stdout: string
  /** The cgroup's OOM kills went up while the CLI ran. */
  oomKilled: boolean
}

/** A CLI run as the contract's failure, or the outcome of a conversion that wrote a file. */
export function interpretRun(run: CliRun): CliOutcome {
  if (run.signal === 'SIGXCPU' || (run.signal === 'SIGKILL' && run.oomKilled))
    throw new Failure(
      'resource_limit_exceeded',
      run.signal === 'SIGXCPU'
        ? 'the converter ran out of CPU time'
        : 'the converter ran out of memory',
    )
  if (run.signal)
    throw new Failure('converter_crashed', `the converter was stopped by ${run.signal}`)
  if (run.code === 2) throw new Failure('internal_error', 'the converter refused its command line')
  const outcome = parseCliOutcome(run.stdout)
  if (run.code !== 0 || !outcome)
    throw new Failure('converter_crashed', `the converter exited ${run.code} without an outcome`)
  const detail = outcome.detail ?? ''
  switch (outcome.outcome) {
    case 'converted':
      return outcome
    case 'budget_exceeded':
      throw new Failure(
        'resource_budget_exceeded',
        (outcome.exceeded ?? [])
          .map((e) => `${e.dimension}: ${e.measured} > ${e.allowed}`)
          .join('; ') || detail,
      )
    case 'unsupported_version':
      throw new Failure('unsupported_format', detail)
    case 'read_failed':
      throw new Failure('converter_crashed', `acadrust could not read the drawing: ${detail}`)
    case 'panicked':
      throw new Failure('converter_crashed', `acadrust panicked: ${detail}`)
    case 'no_geometry':
    case 'assembly_failed':
    case 'output_invalid':
      throw new Failure('converter_output_invalid', detail)
    case 'write_failed':
      throw new Failure(
        outcome.writeError === 'storage_full' ? 'resource_limit_exceeded' : 'converter_crashed',
        `the GLB could not be written: ${detail}`,
      )
    default:
      throw new Failure(
        'converter_crashed',
        `the converter printed an unknown outcome ${outcome.outcome}`,
      )
  }
}

// ---------------------------------------------------------------- the result

export interface Warning {
  code: string
  message: string
  severity: 'info' | 'review' | 'block'
}

/** The facts the CLI printed as the report's units, coverage, dependencies and warnings. */
export function describeDrawing(
  outcome: CliOutcome,
  request: Request,
  profile: ResolvedProfile,
): {
  units: Json
  coverage: NonNullable<CliOutcome['coverage']>
  dependencies: { kind: 'dwg-xref'; reference: string; state: 'present' | 'missing' }[]
  warnings: Warning[]
} {
  const warnings: Warning[] = []
  const u = outcome.units
  const normalizations: { kind: string; value: string }[] = []
  if (u) {
    normalizations.push({
      kind: 'unit-scale',
      value: `${u.metresPerUnit} m per drawing unit (${u.name})`,
    })
    normalizations.push({ kind: 'axis', value: 'Z up to Y up: (x, y, z) -> (x, z, -y)' })
    if (u.basePoint.some((n) => n !== 0))
      normalizations.push({
        kind: 'origin',
        value: `$INSBASE (${u.basePoint.join(', ')}) drawing units became the origin`,
      })
    if (u.evidence === 'assumed')
      warnings.push({
        code: 'units-assumed',
        message:
          'The drawing declares no units ($INSUNITS); it was read as millimetres. If that is wrong, convert it again with the source units stated.',
        severity: 'review',
      })
    if (u.evidence === 'override')
      warnings.push({
        code: 'units-override',
        message: `Units stated by a person: ${u.name}.`,
        severity: 'info',
      })
  }
  for (const d of outcome.dropped ?? [])
    warnings.push({
      code: 'fills-dropped',
      message: `${d.fills} fill(s) of ${d.kind} entities (${d.triangles} triangles) were not written: ${d.reason}.`,
      severity: SURFACE_KINDS.has(d.kind) ? 'review' : 'info',
    })
  for (const s of outcome.skipped ?? [])
    warnings.push({
      code: 'entities-skipped',
      message: `${s.count} ${s.kind} entit${s.count === 1 ? 'y was' : 'ies were'} skipped: ${s.reason}.`,
      severity: 'info',
    })
  if (outcome.degenerateTriangles)
    warnings.push({
      code: 'degenerate-triangles',
      message: `${outcome.degenerateTriangles} zero-area triangle(s) were removed.`,
      severity: 'info',
    })
  const skippedRecords = outcome.drawing?.skippedSourceRecords ?? 0
  const recovered = outcome.drawing?.recoveredErrors ?? 0
  if (skippedRecords || recovered)
    warnings.push({
      code: 'source-records-skipped',
      message: `acadrust left out ${skippedRecords} record(s) of the file it could not read and recovered from ${recovered} error(s); what they held is not in the output.`,
      severity: 'review',
    })
  const dependencyNames = new Set(
    request.manifest.entries
      .filter((e) => e.role === 'dependency')
      .map((e) => basename(e.path).toLowerCase()),
  )
  const dependencies = (outcome.xrefs ?? []).map((x) => {
    const name = x.path.split(/[\\/]/).at(-1)?.toLowerCase() ?? ''
    return {
      kind: 'dwg-xref' as const,
      reference: x.path.slice(0, 512),
      state: name && dependencyNames.has(name) ? ('present' as const) : ('missing' as const),
    }
  })
  if (dependencies.length)
    warnings.push({
      code: 'external-references',
      message: `The drawing references ${dependencies.length} external drawing(s). acadrust does not load external references, so what they hold is not in the output.`,
      severity: 'review',
    })
  if (profile.delivery)
    warnings.push({
      code: 'delivery-not-produced',
      message: `This route writes the master only; no ${profile.delivery.tier} delivery file was made.`,
      severity: 'info',
    })
  return {
    units: {
      source: u
        ? { system: u.name, metresPerUnit: u.metresPerUnit, evidence: u.evidence }
        : { system: 'unknown', metresPerUnit: null, evidence: 'assumed' },
      normalizedTo: 'metres-y-up',
      normalizations,
    },
    coverage: outcome.coverage ?? [],
    dependencies,
    warnings,
  }
}

/** The schema takes positive figures only: a dimension the GLB does not have is written as 1. */
export function reportable(measured: Budget): { measured: Budget; absent: BudgetKey[] } {
  const absent = BUDGET_KEYS.filter((k) => measured[k] < 1)
  return {
    measured: Object.fromEntries(BUDGET_KEYS.map((k) => [k, Math.max(1, measured[k])])) as Budget,
    absent,
  }
}

export interface Tool {
  name: string
  version: string
  sha256OrImageDigest: string
}

export interface ResultInput {
  request: Request
  profile: ResolvedProfile | null
  /** The CLI's outcome, also on a budget failure, which carries what it measured. */
  outcome: CliOutcome | null
  failure: Failure | null
  output: { bytes: number; sha256: string } | null
  tools: Tool[]
  timing: { startedAt: string; finishedAt: string; wallTimeMs: number }
  resources: { peakMemoryBytes: number; cpuTimeMs: number }
}

/** `result.json` (contract §6 and §6.1) from everything the adapter learned. */
export function buildResult(input: ResultInput) {
  const { request, profile, outcome, failure, output } = input
  const described = outcome && profile ? describeDrawing(outcome, request, profile) : null
  const warnings = [...(described?.warnings ?? [])]
  const limits = profile?.master.budget ?? null
  let measured: Budget | null = null
  if (outcome?.measured) {
    const shown = reportable(outcome.measured)
    measured = shown.measured
    if (shown.absent.length)
      warnings.push({
        code: 'measured-as-one',
        message: `The GLB has no ${shown.absent.join(', ')}; the report shows 1, the schema's least value.`,
        severity: 'info',
      })
  }
  if (!limits || !measured)
    warnings.push({
      code: 'budgets-not-measured',
      message: 'No output was measured.',
      severity: 'info',
    })
  const exceeded = (outcome?.exceeded ?? []).map(
    (e) => `${e.dimension}: ${e.measured} > ${e.allowed}`,
  )
  // What became of each entity is only true of an output that exists.
  const coverage = output ? (described?.coverage ?? []) : []
  const dependencies = described?.dependencies ?? []
  const safeToReview =
    !failure && output !== null && !exceeded.length && !warnings.some((w) => w.severity === 'block')
  const eligibleForPublication =
    safeToReview &&
    !coverage.some((c) => c.accounting === 'unaccounted') &&
    dependencies.every((d) => d.state === 'present')
  const ones = Object.fromEntries(BUDGET_KEYS.map((k) => [k, 1])) as Budget
  const report = {
    contractVersion: CONTRACT_VERSION,
    jobId: request.jobId,
    attemptId: request.attemptId,
    converter: { route: 'acadrust', tools: input.tools },
    applicationGitSha: request.applicationGitSha,
    sourceManifestSha256: request.manifest.manifestSha256,
    outputSha256: output ? { [OUTPUT_NAME]: output.sha256 } : {},
    resolvedProfile: profile,
    appliedTessellation: {
      // Only once something was tessellated, and then the request itself: never coarsened.
      linearDeflectionMm:
        outcome?.measured && profile ? profile.master.tessellation.linearDeflectionMm : null,
      // acadrust has a chord tolerance only (contract §5.3).
      angularDeflectionDeg: null,
    },
    timing: input.timing,
    resources: input.resources,
    units: described?.units ?? {
      source: { system: 'unknown', metresPerUnit: null, evidence: 'assumed' },
      normalizedTo: 'metres-y-up',
      normalizations: [],
    },
    hierarchy: 'top-level-entities',
    coverage,
    dependencies,
    dependencyDiscovery: 'direct-references-only',
    budgets: { limits: limits ?? ones, measured: measured ?? ones, exceeded },
    reductions: [],
    warnings,
    fidelity: [],
    repeatability: 'unverified',
    safeToReview,
    eligibleForPublication,
  }
  if (failure || !output)
    return {
      contractVersion: CONTRACT_VERSION,
      status: 'failed' as const,
      failure: failure
        ? { code: failure.code, detail: failure.detail }
        : { code: 'internal_error' as const, detail: 'no output and no failure' },
      outputs: [],
      report,
    }
  const review = warnings.some((w) => w.severity === 'review') || !eligibleForPublication
  return {
    contractVersion: CONTRACT_VERSION,
    status: review ? ('review_required' as const) : ('succeeded' as const),
    outputs: [
      {
        role: 'master' as const,
        path: OUTPUT_NAME,
        bytes: output.bytes,
        sha256: output.sha256,
        mediaType: 'model/gltf-binary',
      },
    ],
    report,
  }
}

// ---------------------------------------------------------------- running it

export interface AdapterEnvironment {
  IMPORT_REQUEST_FILE?: string
  IMPORT_INPUT_ROOT?: string
  IMPORT_ATTEMPT_ROOT?: string
  IMPORT_ACADRUST_CLI?: string
}

/** A kernel file (cgroup, proc). They report a size of 0, so they are read to their end. */
const kernelFile = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

const oomKills = (): number | null => {
  const value = /^oom_kill (\d+)$/m.exec(kernelFile('/sys/fs/cgroup/memory.events') ?? '')?.[1]
  return value ? Number(value) : null
}

/** Peak memory of the worker's cgroup and CPU time of this process and its children, if known. */
function resources(): { peakMemoryBytes: number; cpuTimeMs: number } {
  const peak = Number(kernelFile('/sys/fs/cgroup/memory.peak')?.trim())
  let cpuTimeMs = Math.round(process.cpuUsage().user / 1000 + process.cpuUsage().system / 1000)
  // utime, stime, cutime and cstime (fields 14 to 17) count this process and its reaped children.
  const stat = kernelFile('/proc/self/stat')
  const fields = stat?.slice(stat.lastIndexOf(')') + 2).split(' ')
  if (fields && fields.length > 14)
    cpuTimeMs = [11, 12, 13, 14].reduce((sum, i) => sum + Number(fields[i]), 0) * 10
  return { peakMemoryBytes: Number.isSafeInteger(peak) ? peak : 0, cpuTimeMs }
}

function runCli(cli: string, args: string[], cwd: string): Promise<CliRun> {
  const before = oomKills()
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, {
      cwd,
      env: { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, LANG: 'C.UTF-8' },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const chunks: Buffer[] = []
    let size = 0
    let overflow = false
    child.stdout!.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_CLI_STDOUT_BYTES) {
        overflow = true
        child.kill('SIGKILL')
      } else chunks.push(chunk)
    })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      const after = oomKills()
      resolve({
        code,
        signal: overflow ? null : signal,
        stdout: overflow ? '' : Buffer.concat(chunks).toString('utf8'),
        oomKilled: before !== null && after !== null && after > before,
      })
    })
  })
}

const iso = (ms: number) => new Date(ms).toISOString()

/** One attempt, start to `result.json`. Returns the result's status. */
export async function runAdapter(env: AdapterEnvironment, adapterFile: string): Promise<string> {
  const started = Date.now()
  const { IMPORT_REQUEST_FILE, IMPORT_INPUT_ROOT, IMPORT_ATTEMPT_ROOT, IMPORT_ACADRUST_CLI } = env
  if (!IMPORT_REQUEST_FILE || !IMPORT_INPUT_ROOT || !IMPORT_ATTEMPT_ROOT || !IMPORT_ACADRUST_CLI)
    throw new Error('the worker did not name the request, the input, the attempt root or the CLI')
  const raw = readSmallFile(IMPORT_REQUEST_FILE, MAX_REQUEST_BYTES)
  if (!raw) throw new Error('request.json is missing or too large')
  const value = JSON.parse(raw.toString('utf8')) as unknown
  // Without its identifiers no result can be echoed; that is the worker's fault, not the file's.
  const request = parseRequest(value)
  const outputDir = join(IMPORT_ATTEMPT_ROOT, 'output')
  const outputPath = join(outputDir, OUTPUT_NAME)
  const cliFile = hashFile(IMPORT_ACADRUST_CLI)
  const adapter = hashFile(adapterFile)

  let profile: ResolvedProfile | null = null
  let outcome: CliOutcome | null = null
  let failure: Failure | null = null
  let output: { bytes: number; sha256: string } | null = null
  try {
    const primary = verifyInput(request, IMPORT_INPUT_ROOT)
    const inputPath = join(IMPORT_INPUT_ROOT, primary.path)
    const format = detectFormat(readHead(inputPath))
    if (format === 'unknown')
      throw new Failure('unsupported_format', 'the primary file is neither a DWG nor a DXF drawing')
    profile = resolveProfile(request.profile)
    const { units } = routeOptions(request.options)
    const run = await runCli(
      IMPORT_ACADRUST_CLI,
      cliArguments({
        cli: IMPORT_ACADRUST_CLI,
        input: inputPath,
        output: outputPath,
        format,
        linearDeflectionMm: profile.master.tessellation.linearDeflectionMm,
        units,
        budget: profile.master.budget,
      }),
      join(IMPORT_ATTEMPT_ROOT, 'scratch'),
    )
    outcome = parseCliOutcome(run.stdout)
    outcome = interpretRun(run)
    const written = hashFile(outputPath)
    if (!written || written.bytes === 0 || written.bytes !== outcome.measured?.maxBytes)
      throw new Failure('converter_output_invalid', 'the converter reported a GLB it did not write')
    output = written
  } catch (error) {
    if (!(error instanceof Failure)) throw error
    failure = error
    // A failed attempt leaves nothing under output/.
    rmSync(outputPath, { force: true })
    rmSync(`${outputPath}.partial`, { force: true })
  }

  const tools: Tool[] = [
    {
      name: 'acadrust',
      version: outcome?.tool?.acadrust ?? 'not run',
      sha256OrImageDigest: cliFile?.sha256 ?? 'missing',
    },
    {
      name: 'acadrust-import',
      version: outcome?.tool?.cli ?? 'not run',
      sha256OrImageDigest: cliFile?.sha256 ?? 'missing',
    },
    {
      name: 'import-adapter',
      version: CONTRACT_VERSION,
      sha256OrImageDigest: adapter?.sha256 ?? 'missing',
    },
  ]
  const finished = Date.now()
  const result = buildResult({
    request,
    profile,
    outcome,
    failure,
    output,
    tools,
    timing: { startedAt: iso(started), finishedAt: iso(finished), wallTimeMs: finished - started },
    resources: resources(),
  })
  writeJsonAtomically(join(IMPORT_ATTEMPT_ROOT, 'result.json'), result)
  return result.status
}

/**
 * The acadrust route: its route table entry, the adapter's checks and its mapping of the CLI's
 * outcome to `result.json` (`slot/acadrust/adapter.ts`), with a stand-in CLI. The real CLI runs in
 * the worker image (`slot-image.test.ts`); its output for the committed fixture is admitted here
 * with core's check.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectEmbeddedGlb } from '@pascal-app/core'
import {
  MASTER_BUDGET as CORE_MASTER_BUDGET,
  ConversionRequestSchema,
  ConversionResultSchema,
  computeManifestSha256,
  canonicalJson as coreCanonicalJson,
  resolveProfile as coreResolveProfile,
  createManifest,
  RouteSchema,
} from '@pascal-app/core/import-contract'
import { admitModels } from '../review/admission'
import {
  BUDGET_KEYS,
  buildResult,
  type CliOutcome,
  canonicalJson,
  cliArguments,
  detectFormat,
  Failure,
  interpretRun,
  MASTER_BUDGET,
  manifestSha256,
  NAMED_PROFILES,
  parseRequest,
  resolveProfile,
  routeOptions,
  runAdapter,
  verifyInput,
} from './slot/acadrust/adapter'

const REPO = fileURLToPath(new URL('../../../../../', import.meta.url))
const FIXTURES = join(REPO, 'tools/import-worker/acadrust/fixtures')
const ADAPTER = fileURLToPath(new URL('./slot/acadrust/adapter.ts', import.meta.url))
const GIT_SHA = 'a'.repeat(40)
const MiB = 1024 * 1024

/** What the CLI printed for `box-and-mesh.dxf` at 0.01 mm, recorded from the real binary. */
const FIXTURE_OUTCOME: CliOutcome = {
  outcome: 'converted',
  tool: { acadrust: '0.6.9 (a250a04e55413ada173b854286eb86e6812d3a50)', cli: '0.1.0' },
  drawing: { version: 'AC1024', recoveredErrors: 0, skippedSourceRecords: 0 },
  units: {
    insunits: 4,
    name: 'millimeters',
    metresPerUnit: 0.001,
    evidence: 'file-header',
    basePoint: [0, 0, 0],
  },
  coverage: [
    { kind: 'Face3D', count: 6, accounting: 'in-output' },
    { kind: 'Mesh', count: 1, accounting: 'in-output' },
  ],
  dropped: [],
  skipped: [],
  xrefs: [],
  degenerateTriangles: 0,
  parts: 7,
  measured: {
    maxBytes: 9428,
    maxTriangles: 18,
    maxNodes: 9,
    maxPrimitives: 7,
    maxMaterials: 2,
    maxImageSidePx: 0,
    maxTotalImagePixels: 0,
    maxDecodedTextureBytes: 0,
    maxDecodedAccessorBytes: 1388,
    maxAnimationChannels: 0,
    maxLoaderArrayBytes: 4164,
  },
}

const temporary: string[] = []
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'acadrust-adapter-'))
  temporary.push(dir)
  return dir
}
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

/** An attempt as the worker lays it out: the request, a read-only input and an attempt root. */
async function attempt(
  files: { path: string; data: Buffer | string; role?: 'primary' | 'dependency' }[],
  overrides: Record<string, unknown> = {},
) {
  const root = tempDir()
  const input = join(root, 'in', 'input')
  const out = join(root, 'out')
  for (const dir of [input, join(out, 'scratch'), join(out, 'output'), join(out, 'logs')])
    mkdirSync(dir, { recursive: true })
  for (const f of files) {
    mkdirSync(join(input, f.path, '..'), { recursive: true })
    writeFileSync(join(input, f.path), f.data)
  }
  const manifest = await createManifest(
    files.map((f) => ({
      path: f.path,
      role: f.role ?? 'primary',
      bytes: Buffer.byteLength(f.data),
      sha256: sha256(f.data),
    })),
  )
  const request = ConversionRequestSchema.parse({
    contractVersion: '1.0',
    jobId: 'job_1',
    attemptId: 'attempt_1',
    manifest,
    route: 'auto',
    profile: 'preserve-detail',
    limits: {
      memoryBytes: 2048 * MiB,
      wallTimeMs: 300_000,
      cpuTimeMs: 600_000,
      maxProcesses: 128,
      scratchBytes: 1024 * MiB,
      outputBytes: 80 * MiB,
      logBytes: MiB,
      openFiles: 1024,
    },
    capabilities: { selfHostedViewerDecoders: false },
    applicationGitSha: GIT_SHA,
    ...overrides,
  })
  const requestFile = join(root, 'in', 'request.json')
  writeFileSync(requestFile, JSON.stringify(request))
  return { root, input, out, request, requestFile }
}

/**
 * A stand-in for the CLI: records its arguments, copies `glb` to its `--output` when given, and
 * prints `stdout`. The adapter gives it no environment of the test's, so everything is baked in.
 */
function fakeCli(dir: string, stdout: string, glb: string | null, exit = 0) {
  const path = join(dir, 'fake-acadrust-import')
  writeFileSync(
    path,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > '${join(dir, 'args.txt')}'`,
      'out=""',
      'while [ $# -gt 1 ]; do [ "$1" = "--output" ] && out="$2"; shift 2; done',
      glb ? `cp '${glb}' "$out"` : ':',
      "cat <<'OUTCOME'",
      stdout,
      'OUTCOME',
      `exit ${exit}`,
    ].join('\n'),
  )
  chmodSync(path, 0o755)
  return path
}

const environment = (a: Awaited<ReturnType<typeof attempt>>, cli: string) => ({
  IMPORT_REQUEST_FILE: a.requestFile,
  IMPORT_INPUT_ROOT: a.input,
  IMPORT_ATTEMPT_ROOT: a.out,
  IMPORT_ACADRUST_CLI: cli,
})

const readResult = (out: string) =>
  ConversionResultSchema.parse(JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')))

const failureOf = (fn: () => unknown) => {
  try {
    fn()
  } catch (error) {
    if (error instanceof Failure) return { code: error.code, detail: error.detail }
    throw error
  }
  throw new Error('expected a Failure')
}

describe('route table', () => {
  const table = JSON.parse(
    readFileSync(fileURLToPath(new URL('./slot/routes.json', import.meta.url)), 'utf8'),
  )
  const route = table.routes.acadrust
  const dockerfile = readFileSync(join(REPO, 'Dockerfile.import-worker'), 'utf8')

  test('names the contract route for .dwg and .dxf', () => {
    expect(table.protocol).toBe(1)
    expect(RouteSchema.safeParse('acadrust').success).toBe(true)
    expect(route.extensions).toEqual(['.dwg', '.dxf'])
  })

  test('is a fixed argument vector of files the image installs', () => {
    expect(route.argv).toEqual(['/usr/local/bin/node', '/opt/import-worker/acadrust/adapter.mjs'])
    expect(route.env).toEqual({
      IMPORT_ACADRUST_CLI: '/opt/import-worker/acadrust/acadrust-import',
    })
    for (const path of [route.argv[1], route.env.IMPORT_ACADRUST_CLI])
      expect(dockerfile).toContain(` ${path}\n`)
  })

  test('the image builds acadrust-import only; acadrust-extract runs on an agent machine', () => {
    expect(dockerfile).toContain(
      'cargo build --release --locked --offline -j 2 --bin acadrust-import\n',
    )
    expect(dockerfile).not.toContain('acadrust-extract')
  })
})

describe('shared numbers match core', () => {
  test('budgets and named profiles', () => {
    expect(MASTER_BUDGET).toEqual(CORE_MASTER_BUDGET)
    expect(BUDGET_KEYS).toEqual(Object.keys(CORE_MASTER_BUDGET) as typeof BUDGET_KEYS)
    for (const id of ['preserve-detail', 'balanced', 'lightweight-mobile'] as const)
      expect(NAMED_PROFILES[id]).toEqual(coreResolveProfile(id) as never)
  })

  test('canonical JSON and the manifest hash', async () => {
    const value = { b: [1, 'é', { z: null, a: true }], a: 'x', A: 0 }
    expect(canonicalJson(value)).toBe(coreCanonicalJson(value))
    const manifest = await createManifest([
      { path: 'b/z.dwg', role: 'dependency', bytes: 3, sha256: sha256('abc') },
      { path: 'a.dxf', role: 'primary', bytes: 0, sha256: sha256('') },
    ])
    expect(manifestSha256(manifest)).toBe(await computeManifestSha256(manifest))
  })
})

describe('request and input', () => {
  test('a contract of another major is refused', async () => {
    const a = await attempt([{ path: 'a.dxf', data: 'x' }])
    expect(failureOf(() => parseRequest({ ...a.request, contractVersion: '2.0' })).code).toBe(
      'contract_version_unsupported',
    )
  })

  test('another route is refused', async () => {
    const a = await attempt([{ path: 'a.dxf', data: 'x' }])
    expect(
      failureOf(() => parseRequest({ ...a.request, route: 'opencadstudio-step-occt' })).code,
    ).toBe('request_invalid')
  })

  test('the input matches its manifest', async () => {
    const a = await attempt([
      { path: 'a.dxf', data: 'drawing' },
      { path: 'refs/b.dwg', data: 'reference', role: 'dependency' },
    ])
    expect(verifyInput(parseRequest(a.request), a.input).path).toBe('a.dxf')
  })

  test('a changed byte, an extra file and a link are each a mismatch', async () => {
    const changed = await attempt([{ path: 'a.dxf', data: 'drawing' }])
    writeFileSync(join(changed.input, 'a.dxf'), 'drawinG')
    expect(failureOf(() => verifyInput(parseRequest(changed.request), changed.input)).code).toBe(
      'manifest_mismatch',
    )

    const extra = await attempt([{ path: 'a.dxf', data: 'drawing' }])
    writeFileSync(join(extra.input, 'b.dxf'), 'unlisted')
    expect(failureOf(() => verifyInput(parseRequest(extra.request), extra.input)).code).toBe(
      'manifest_mismatch',
    )

    const linked = await attempt([{ path: 'a.dxf', data: 'drawing' }])
    rmSync(join(linked.input, 'a.dxf'))
    symlinkSync('/etc/hosts', join(linked.input, 'a.dxf'))
    expect(failureOf(() => verifyInput(parseRequest(linked.request), linked.input)).code).toBe(
      'manifest_mismatch',
    )
  })

  test('a tampered manifest hash is a mismatch', async () => {
    const a = await attempt([{ path: 'a.dxf', data: 'drawing' }])
    const request = parseRequest(a.request)
    request.manifest.entries[0]!.bytes = 8
    expect(failureOf(() => verifyInput(request, a.input)).code).toBe('manifest_mismatch')
  })

  test('more files than the source ceiling', async () => {
    const files = Array.from({ length: 65 }, (_, i) => ({
      path: `f${String(i).padStart(2, '0')}.dwg`,
      data: `${i}`,
      role: (i === 0 ? 'primary' : 'dependency') as 'primary' | 'dependency',
    }))
    const a = await attempt(files)
    expect(failureOf(() => verifyInput(parseRequest(a.request), a.input))).toEqual({
      code: 'source_budget_exceeded',
      detail: 'files: 65 > 64',
    })
  })
})

describe('format detection reads bytes, not names', () => {
  test.each([
    ['AC1032\0\0\0\0\0', 'dwg'],
    ['AC1.50 old', 'dwg'],
    ['AutoCAD Binary DXF\r\n\x1a\0rest', 'dxf'],
    ['  0\nSECTION\n  2\nHEADER\n', 'dxf'],
    ['\ufeff  0\r\nSECTION\r\n', 'dxf'],
    ['999\nmade by hand\n  0\nSECTION\n', 'dxf'],
    ['\x89PNG\r\n\x1a\n', 'unknown'],
    ['This is a text file, not a drawing.\n', 'unknown'],
    ['', 'unknown'],
  ])('%j is %s', (head, format) => {
    expect(detectFormat(Buffer.from(head, 'utf8'))).toBe(format as 'dwg' | 'dxf' | 'unknown')
  })

  test('the committed fixtures', () => {
    expect(detectFormat(readFileSync(join(FIXTURES, 'box-and-mesh.dxf')))).toBe('dxf')
    expect(detectFormat(readFileSync(join(FIXTURES, 'box-and-mesh.dwg')))).toBe('dwg')
  })
})

describe('profile and options', () => {
  const custom = {
    id: 'custom',
    tessellation: { linearDeflectionMm: 0.1, angularDeflectionDeg: 20 },
    master: { ...CORE_MASTER_BUDGET, maxNodes: 4 },
    compression: 'none',
    reduction: 'forbidden',
  }

  test('a custom profile resolves as core resolves it', () => {
    expect(resolveProfile(custom)).toEqual(coreResolveProfile(custom as never) as never)
  })

  test('a tessellation finer than the contract allows, or a ceiling above it, is refused', () => {
    const fine = { ...custom, tessellation: { linearDeflectionMm: 0.001, angularDeflectionDeg: 5 } }
    expect(failureOf(() => resolveProfile(fine)).code).toBe('request_invalid')
    const loose = { ...custom, master: { ...CORE_MASTER_BUDGET, maxNodes: 20_001 } }
    expect(failureOf(() => resolveProfile(loose)).code).toBe('request_invalid')
    expect(failureOf(() => resolveProfile('everything')).code).toBe('request_invalid')
  })

  test('an option this route does not offer is refused, never ignored', () => {
    expect(routeOptions({})).toEqual({ units: null })
    expect(routeOptions({ hierarchy: 'by-entity', sourceUnits: 'cm' })).toEqual({ units: 'cm' })
    expect(failureOf(() => routeOptions({ hierarchy: 'flat' })).code).toBe('capability_unsupported')
    expect(failureOf(() => routeOptions({ hiddenObjects: 'exclude' })).code).toBe(
      'capability_unsupported',
    )
    expect(failureOf(() => routeOptions({ sourceUnits: 'yd' })).code).toBe('request_invalid')
  })

  test('the CLI gets fixed flags with validated values only', () => {
    const args = cliArguments({
      cli: '/opt/cli',
      input: '/slot/in/input/a b.dxf',
      output: '/slot/out/output/model.glb',
      format: 'dxf',
      linearDeflectionMm: 0.01,
      units: null,
      budget: MASTER_BUDGET,
    })
    expect(args.slice(0, 8)).toEqual([
      '--input',
      '/slot/in/input/a b.dxf',
      '--output',
      '/slot/out/output/model.glb',
      '--format',
      'dxf',
      '--linear-deflection-mm',
      '0.01',
    ])
    expect(args.slice(8).filter((_, i) => i % 2 === 0)).toEqual(BUDGET_KEYS.map((k) => `--${k}`))
    expect(
      cliArguments({
        cli: '/opt/cli',
        input: 'i',
        output: 'o',
        format: 'dwg',
        linearDeflectionMm: 1,
        units: 'in',
        budget: MASTER_BUDGET,
      }).slice(8, 10),
    ).toEqual(['--units', 'in'])
  })
})

describe('the CLI outcome as a contract failure', () => {
  const run = (
    outcome: Partial<CliOutcome> | string,
    extra: Partial<Parameters<typeof interpretRun>[0]> = {},
  ) =>
    failureOf(() =>
      interpretRun({
        code: 0,
        signal: null,
        oomKilled: false,
        stdout: typeof outcome === 'string' ? outcome : JSON.stringify(outcome),
        ...extra,
      }),
    )

  test('a conversion is returned as it was printed', () => {
    const printed = JSON.stringify(FIXTURE_OUTCOME)
    expect(
      interpretRun({ code: 0, signal: null, oomKilled: false, stdout: `${printed}\n` }),
    ).toEqual(FIXTURE_OUTCOME)
  })

  test('each outcome maps to its code', () => {
    expect(
      run({
        outcome: 'budget_exceeded',
        exceeded: [
          { dimension: 'maxPrimitives', measured: 5001, allowed: 5000 },
          { dimension: 'maxNodes', measured: 20_002, allowed: 20_000 },
        ],
      }),
    ).toEqual({
      code: 'resource_budget_exceeded',
      detail: 'maxPrimitives: 5001 > 5000; maxNodes: 20002 > 20000',
    })
    expect(run({ outcome: 'unsupported_version', detail: 'AC1009' }).code).toBe(
      'unsupported_format',
    )
    expect(run({ outcome: 'read_failed', detail: 'Parse error: x' })).toEqual({
      code: 'converter_crashed',
      detail: 'acadrust could not read the drawing: Parse error: x',
    })
    expect(run({ outcome: 'panicked', detail: 'index out of bounds' }).code).toBe(
      'converter_crashed',
    )
    expect(run({ outcome: 'no_geometry', detail: 'no faces' }).code).toBe(
      'converter_output_invalid',
    )
    expect(run({ outcome: 'write_failed', writeError: 'storage_full' }).code).toBe(
      'resource_limit_exceeded',
    )
    expect(run({ outcome: 'write_failed', writeError: 'other' }).code).toBe('converter_crashed')
    expect(run({ outcome: 'something new' }).code).toBe('converter_crashed')
  })

  test('signals, exits and unreadable output', () => {
    expect(run('', { signal: 'SIGKILL', oomKilled: true }).code).toBe('resource_limit_exceeded')
    expect(run('', { signal: 'SIGXCPU' }).code).toBe('resource_limit_exceeded')
    expect(run('', { signal: 'SIGKILL' }).code).toBe('converter_crashed')
    expect(run('', { signal: 'SIGSEGV' }).code).toBe('converter_crashed')
    expect(run('', { code: 2 }).code).toBe('internal_error')
    expect(run('{"outcome":"converted"}', { code: 101 }).code).toBe('converter_crashed')
    expect(run('not json').code).toBe('converter_crashed')
  })
})

describe('result.json', () => {
  const base = async () => {
    const a = await attempt([{ path: 'a.dxf', data: 'drawing' }])
    return {
      request: parseRequest(a.request),
      profile: NAMED_PROFILES['preserve-detail']!,
      tools: [{ name: 'acadrust', version: '0.6.9', sha256OrImageDigest: 'x' }],
      timing: { startedAt: 'a', finishedAt: 'b', wallTimeMs: 1 },
      resources: { peakMemoryBytes: 0, cpuTimeMs: 0 },
    }
  }
  const output = { bytes: 9428, sha256: sha256('glb') }

  test('a clean conversion succeeds and is eligible', async () => {
    const result = ConversionResultSchema.parse(
      buildResult({ ...(await base()), outcome: FIXTURE_OUTCOME, failure: null, output }),
    )
    expect(result.status).toBe('succeeded')
    expect(result.outputs).toEqual([
      {
        role: 'master',
        path: 'model.glb',
        bytes: 9428,
        sha256: output.sha256,
        mediaType: 'model/gltf-binary',
      },
    ])
    const r = result.report
    expect(r.converter.route).toBe('acadrust')
    expect(r.outputSha256).toEqual({ 'model.glb': output.sha256 })
    expect(r.hierarchy).toBe('top-level-entities')
    expect(r.appliedTessellation).toEqual({ linearDeflectionMm: 0.01, angularDeflectionDeg: null })
    expect(r.units.source).toEqual({
      system: 'millimeters',
      metresPerUnit: 0.001,
      evidence: 'file-header',
    })
    expect(r.units.normalizations.map((n) => n.kind)).toEqual(['unit-scale', 'axis'])
    expect(r.coverage).toEqual(FIXTURE_OUTCOME.coverage as never)
    expect(r.budgets.limits).toEqual(CORE_MASTER_BUDGET)
    expect(r.budgets.measured.maxTriangles).toBe(18)
    // No image or animation: the schema's least value, said in an info warning.
    expect(r.budgets.measured.maxImageSidePx).toBe(1)
    expect(r.warnings.map((w) => [w.code, w.severity])).toEqual([['measured-as-one', 'info']])
    expect(r.safeToReview).toBe(true)
    expect(r.eligibleForPublication).toBe(true)
  })

  test('assumed units, an unaccounted entity and lost faces need review', async () => {
    const outcome: CliOutcome = {
      ...FIXTURE_OUTCOME,
      units: { ...FIXTURE_OUTCOME.units!, insunits: 0, evidence: 'assumed', basePoint: [5, 0, 0] },
      coverage: [
        ...FIXTURE_OUTCOME.coverage!,
        { kind: 'Other', count: 1, accounting: 'unaccounted' },
      ],
      dropped: [{ kind: 'Solid3D', reason: 'no normals', fills: 2, triangles: 40 }],
    }
    const result = ConversionResultSchema.parse(
      buildResult({ ...(await base()), outcome, failure: null, output }),
    )
    expect(result.status).toBe('review_required')
    expect(result.report.safeToReview).toBe(true)
    expect(result.report.eligibleForPublication).toBe(false)
    expect(result.report.units.source.evidence).toBe('assumed')
    expect(result.report.units.normalizations.map((n) => n.kind)).toEqual([
      'unit-scale',
      'axis',
      'origin',
    ])
    const severity = Object.fromEntries(result.report.warnings.map((w) => [w.code, w.severity]))
    expect(severity['units-assumed']).toBe('review')
    expect(severity['fills-dropped']).toBe('review')
  })

  test('an external reference is a missing dependency unless the manifest holds it', async () => {
    const b = await base()
    const outcome = { ...FIXTURE_OUTCOME, xrefs: [{ block: 'Site', path: 'C:\\work\\site.dwg' }] }
    const missing = ConversionResultSchema.parse(
      buildResult({ ...b, outcome, failure: null, output }),
    )
    expect(missing.report.dependencies).toEqual([
      { kind: 'dwg-xref', reference: 'C:\\work\\site.dwg', state: 'missing' },
    ])
    expect(missing.report.eligibleForPublication).toBe(false)
    expect(missing.status).toBe('review_required')

    const withSite = await attempt([
      { path: 'plan.dwg', data: 'plan' },
      { path: 'refs/site.dwg', data: 'site', role: 'dependency' },
    ])
    const present = buildResult({
      ...b,
      request: parseRequest(withSite.request),
      outcome,
      failure: null,
      output,
    })
    expect(present.report.dependencies[0]!.state).toBe('present')
  })

  test('a balanced profile says that no delivery file was made', async () => {
    const result = buildResult({
      ...(await base()),
      profile: NAMED_PROFILES.balanced!,
      outcome: FIXTURE_OUTCOME,
      failure: null,
      output,
    })
    expect(result.report.warnings.find((w) => w.code === 'delivery-not-produced')?.severity).toBe(
      'info',
    )
    expect(result.status).toBe('succeeded')
  })

  test('a budget failure keeps what was measured and lists no output', async () => {
    const outcome: CliOutcome = {
      ...FIXTURE_OUTCOME,
      outcome: 'budget_exceeded',
      exceeded: [{ dimension: 'maxPrimitives', measured: 5001, allowed: 5000 }],
      measured: { ...FIXTURE_OUTCOME.measured!, maxPrimitives: 5001 },
    }
    const failure = new Failure('resource_budget_exceeded', 'maxPrimitives: 5001 > 5000')
    const result = ConversionResultSchema.parse(
      buildResult({ ...(await base()), outcome, failure, output: null }),
    )
    expect(result.status).toBe('failed')
    expect(result.failure).toEqual({
      code: 'resource_budget_exceeded',
      detail: 'maxPrimitives: 5001 > 5000',
    })
    expect(result.outputs).toEqual([])
    expect(result.report.budgets.exceeded).toEqual(['maxPrimitives: 5001 > 5000'])
    expect(result.report.budgets.measured.maxPrimitives).toBe(5001)
    expect(result.report.coverage).toEqual([])
    expect(result.report.safeToReview).toBe(false)
  })

  test('a failure before the CLI ran is still a complete report', async () => {
    const result = ConversionResultSchema.parse(
      buildResult({
        ...(await base()),
        profile: null,
        outcome: null,
        failure: new Failure('manifest_mismatch', 'a.dxf does not match its manifest entry'),
        output: null,
      }),
    )
    expect(result.status).toBe('failed')
    expect(result.report.units.source.evidence).toBe('assumed')
    expect(result.report.warnings.map((w) => w.code)).toEqual(['budgets-not-measured'])
  })
})

describe('one attempt, start to result.json, with a stand-in CLI', () => {
  const fixtureGlb = join(FIXTURES, 'box-and-mesh.glb')
  const fixtureDxf = readFileSync(join(FIXTURES, 'box-and-mesh.dxf'))

  test('a conversion writes the master and its hash', async () => {
    const a = await attempt([{ path: 'drawings/box and mesh.dxf', data: fixtureDxf }])
    const dir = tempDir()
    const cli = fakeCli(dir, JSON.stringify(FIXTURE_OUTCOME), fixtureGlb)
    expect(await runAdapter(environment(a, cli), ADAPTER)).toBe('succeeded')
    const result = readResult(a.out)
    const glb = readFileSync(join(a.out, 'output', 'model.glb'))
    expect(result.outputs[0]!.sha256).toBe(sha256(glb))
    expect(result.report.converter.tools.map((t) => [t.name, t.version])).toEqual([
      ['acadrust', '0.6.9 (a250a04e55413ada173b854286eb86e6812d3a50)'],
      ['acadrust-import', '0.1.0'],
      ['import-adapter', '1.0'],
    ])
    expect(result.report.converter.tools[0]!.sha256OrImageDigest).toBe(sha256(readFileSync(cli)))
    const args = readFileSync(join(dir, 'args.txt'), 'utf8').trim().split('\n')
    expect(args.slice(0, 8)).toEqual([
      '--input',
      join(a.input, 'drawings/box and mesh.dxf'),
      '--output',
      join(a.out, 'output', 'model.glb'),
      '--format',
      'dxf',
      '--linear-deflection-mm',
      '0.01',
    ])
  })

  test('a file that is not a drawing never reaches the CLI', async () => {
    const a = await attempt([{ path: 'a.dxf', data: 'This is a text file, not a drawing.\n' }])
    const dir = tempDir()
    expect(await runAdapter(environment(a, fakeCli(dir, '', null)), ADAPTER)).toBe('failed')
    expect(readResult(a.out).failure?.code).toBe('unsupported_format')
    expect(() => readFileSync(join(dir, 'args.txt'))).toThrow()
  })

  test('a budget failure leaves nothing under output/', async () => {
    const a = await attempt([{ path: 'a.dxf', data: fixtureDxf }])
    const printed = JSON.stringify({
      ...FIXTURE_OUTCOME,
      outcome: 'budget_exceeded',
      exceeded: [{ dimension: 'maxPrimitives', measured: 5001, allowed: 5000 }],
    })
    // A CLI that wrongly leaves a file is cleaned up after.
    const cli = fakeCli(tempDir(), printed, fixtureGlb)
    expect(await runAdapter(environment(a, cli), ADAPTER)).toBe('failed')
    expect(readResult(a.out).failure?.code).toBe('resource_budget_exceeded')
    expect(() => readFileSync(join(a.out, 'output', 'model.glb'))).toThrow()
  })

  test('a reported GLB that was not written is invalid output', async () => {
    const a = await attempt([{ path: 'a.dxf', data: fixtureDxf }])
    const cli = fakeCli(tempDir(), JSON.stringify(FIXTURE_OUTCOME), null)
    expect(await runAdapter(environment(a, cli), ADAPTER)).toBe('failed')
    expect(readResult(a.out).failure?.code).toBe('converter_output_invalid')
  })

  test('a crash is a failed result, not a missing one', async () => {
    const a = await attempt([{ path: 'a.dxf', data: fixtureDxf }])
    const cli = fakeCli(tempDir(), 'thread main panicked', null, 101)
    expect(await runAdapter(environment(a, cli), ADAPTER)).toBe('failed')
    expect(readResult(a.out).failure?.code).toBe('converter_crashed')
  })
})

describe("the real CLI's output for the fixture", () => {
  const glb = new Uint8Array(readFileSync(join(FIXTURES, 'box-and-mesh.glb')))

  test("core's admission check accepts it and measures what the CLI measured", () => {
    const inspection = inspectEmbeddedGlb(glb)
    expect(inspection.issues).toEqual([])
    expect(inspection.measured).toEqual(FIXTURE_OUTCOME.measured!)
  })

  test('it is admitted as the master, with the drawing in metres, Y up', () => {
    const admitted = admitModels([
      { path: 'model.glb', role: 'master', mediaType: 'model/gltf-binary', data: glb, sha256: 'x' },
    ])
    if (!admitted.ok) throw new Error(admitted.detail)
    const { min, max } = admitted.models[0]!.bounds
    const size = max.map((n, i) => n - min[i]!)
    expect(size[0]).toBeCloseTo(0.8, 6)
    expect(size[1]).toBeCloseTo(0.2, 6)
    expect(size[2]).toBeCloseTo(0.3, 6)
  })
})

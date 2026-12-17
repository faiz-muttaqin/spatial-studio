import { describe, expect, test } from 'bun:test'
import {
  DELIVERY_BUDGETS,
  DESKTOP_DELIVERY_BUDGET,
  exceededBudgets,
  exceededSourceLimits,
  MASTER_BUDGET,
  MOBILE_DELIVERY_BUDGET,
  PROCESS_LIMIT_MAXIMA,
  ProcessLimitsSchema,
  SOURCE_LIMITS,
} from './budgets'
import { IsolationReportSchema } from './isolation'
import { createManifest } from './manifest'
import {
  CustomProfileSchema,
  MIN_LINEAR_DEFLECTION_MM,
  ProfileSelectionSchema,
  resolveProfile,
} from './profiles'
import { ConversionRequestSchema } from './request'
import {
  ConversionReportSchema,
  ConversionResultSchema,
  FAILURE_CODES,
  type FailureCode,
  OutputFileSchema,
  toFailureCode,
} from './result'

const MiB = 1024 * 1024
const ZERO = '0'.repeat(64)

describe('budgets are the contract table', () => {
  test('master, desktop and mobile ceilings', () => {
    expect(MASTER_BUDGET).toEqual({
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
    })
    expect(DESKTOP_DELIVERY_BUDGET).toEqual({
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
    })
    expect(MOBILE_DELIVERY_BUDGET.maxBytes).toBe(8 * MiB)
    expect(MOBILE_DELIVERY_BUDGET.maxImageSidePx).toBe(1024)
  })

  test('every tier is hard and nested: mobile within desktop within master', () => {
    for (const k of Object.keys(MASTER_BUDGET) as (keyof typeof MASTER_BUDGET)[]) {
      expect(MOBILE_DELIVERY_BUDGET[k]).toBeLessThanOrEqual(DESKTOP_DELIVERY_BUDGET[k])
      expect(DESKTOP_DELIVERY_BUDGET[k]).toBeLessThanOrEqual(MASTER_BUDGET[k])
    }
    expect(Object.keys(DELIVERY_BUDGETS)).toEqual(['desktop', 'mobile'])
  })

  test('exceededBudgets names every dimension with both numbers', () => {
    const measured = { ...DESKTOP_DELIVERY_BUDGET, maxTriangles: 300_001, maxNodes: 9_000 }
    expect(exceededBudgets(DESKTOP_DELIVERY_BUDGET, measured)).toEqual([
      { dimension: 'maxTriangles', measured: 300_001, allowed: 300_000 },
      { dimension: 'maxNodes', measured: 9_000, allowed: 5_000 },
    ])
    expect(exceededBudgets(DESKTOP_DELIVERY_BUDGET, DESKTOP_DELIVERY_BUDGET)).toEqual([])
  })

  test('source ceilings: per file, per bundle, file count', () => {
    const files = (n: number, bytes: number) => ({
      entries: Array.from({ length: n }, () => ({ bytes })),
    })
    expect(exceededSourceLimits(files(1, SOURCE_LIMITS.maxBytesPerFile))).toEqual([])
    expect(exceededSourceLimits(files(1, SOURCE_LIMITS.maxBytesPerFile + 1))).toHaveLength(1)
    expect(exceededSourceLimits(files(3, 50 * MiB)).join()).toContain('bundleBytes')
    expect(exceededSourceLimits(files(65, 1)).join()).toContain('files: 65')
  })

  test('process limits can only be lowered', () => {
    const maxima = { ...PROCESS_LIMIT_MAXIMA }
    expect(ProcessLimitsSchema.safeParse(maxima).success).toBe(true)
    expect(ProcessLimitsSchema.safeParse({ ...maxima, maxProcesses: 129 }).success).toBe(false)
    expect(
      ProcessLimitsSchema.safeParse({
        ...maxima,
        memoryBytes: PROCESS_LIMIT_MAXIMA.memoryBytes + 1,
      }).success,
    ).toBe(false)
    expect(ProcessLimitsSchema.safeParse({ ...maxima, wallTimeMs: 0 }).success).toBe(false)
  })
})

describe('profiles', () => {
  test('the named profiles resolve to the contract numbers', () => {
    const preserve = resolveProfile('preserve-detail')
    expect(preserve.delivery).toBeUndefined()
    expect(preserve.master.tessellation).toEqual({
      linearDeflectionMm: 0.01,
      angularDeflectionDeg: 5,
    })
    expect(preserve.reduction).toBe('forbidden')
    const balanced = resolveProfile('balanced')
    expect(balanced.delivery).toMatchObject({
      tier: 'desktop',
      tessellation: { linearDeflectionMm: 0.1, angularDeflectionDeg: 20 },
    })
    expect(balanced.compression).toBe('quantize')
    const mobile = resolveProfile('lightweight-mobile')
    expect(mobile.delivery).toMatchObject({
      tier: 'mobile',
      tessellation: { linearDeflectionMm: 1, angularDeflectionDeg: 30 },
    })
    // Draco is not offered by any profile in v1.
    for (const p of [preserve, balanced, mobile])
      expect(['none', 'quantize']).toContain(p.compression)
  })

  const custom = {
    id: 'custom' as const,
    tessellation: { linearDeflectionMm: 0.05, angularDeflectionDeg: 10 },
    master: MASTER_BUDGET,
    delivery: { tier: 'desktop' as const, budget: DESKTOP_DELIVERY_BUDGET },
    compression: 'none' as const,
    reduction: 'forbidden' as const,
  }

  test('a custom profile may lower ceilings and never raise them', () => {
    expect(CustomProfileSchema.safeParse(custom).success).toBe(true)
    expect(
      CustomProfileSchema.safeParse({
        ...custom,
        master: { ...MASTER_BUDGET, maxTriangles: 2_750_001 },
      }).success,
    ).toBe(false)
    expect(
      CustomProfileSchema.safeParse({
        ...custom,
        delivery: { tier: 'mobile', budget: DESKTOP_DELIVERY_BUDGET },
      }).success,
    ).toBe(false)
    expect(
      CustomProfileSchema.safeParse({ ...custom, master: { ...MASTER_BUDGET, maxNodes: 10 } })
        .success,
    ).toBe(true)
  })

  test('a custom loader array ceiling cannot be below its decoded accessor ceiling', () => {
    const low = { ...MASTER_BUDGET, maxLoaderArrayBytes: MASTER_BUDGET.maxDecodedAccessorBytes - 1 }
    expect(CustomProfileSchema.safeParse({ ...custom, master: low }).success).toBe(false)
    // Both figures are within the desktop ceilings, so only the ordering rule can refuse this.
    const delivery = (maxLoaderArrayBytes: number) =>
      CustomProfileSchema.safeParse({
        ...custom,
        delivery: {
          tier: 'desktop',
          budget: {
            ...DESKTOP_DELIVERY_BUDGET,
            maxDecodedAccessorBytes: 32 * MiB,
            maxLoaderArrayBytes,
          },
        },
      }).success
    expect(delivery(32 * MiB)).toBe(true)
    expect(delivery(16 * MiB)).toBe(false)
  })

  test('tessellation has a lower bound and Draco cannot be requested', () => {
    const t = (linearDeflectionMm: number) =>
      CustomProfileSchema.safeParse({
        ...custom,
        tessellation: { linearDeflectionMm, angularDeflectionDeg: 5 },
      }).success
    expect(t(MIN_LINEAR_DEFLECTION_MM)).toBe(true)
    expect(t(0.004)).toBe(false)
    expect(CustomProfileSchema.safeParse({ ...custom, compression: 'draco' }).success).toBe(false)
    expect(ProfileSelectionSchema.safeParse('draco-profile').success).toBe(false)
  })

  test('a custom profile resolves to its own numbers', () => {
    const r = resolveProfile(CustomProfileSchema.parse(custom))
    expect(r.id).toBe('custom')
    expect(r.delivery?.tessellation).toEqual(custom.tessellation)
  })
})

describe('request', () => {
  const base = async () => ({
    contractVersion: '1.0',
    jobId: 'job_1',
    attemptId: 'attempt-1',
    manifest: await createManifest([
      { path: 'model.step', role: 'primary', bytes: 10, sha256: ZERO },
    ]),
    route: 'auto',
    profile: 'balanced',
    limits: { ...PROCESS_LIMIT_MAXIMA },
    capabilities: { selfHostedViewerDecoders: false },
    applicationGitSha: 'a'.repeat(40),
  })

  test('a valid request parses', async () => {
    expect(ConversionRequestSchema.safeParse(await base()).success).toBe(true)
  })

  test.each([
    ['another major', { contractVersion: '2.0' }],
    ['an identifier that could be a path', { jobId: '../x' }],
    ['an empty identifier', { attemptId: '' }],
    ['a route that is not offered', { route: 'shell' }],
    ['limits above the maxima', { limits: { ...PROCESS_LIMIT_MAXIMA, openFiles: 4096 } }],
    ['a git sha that is not a sha', { applicationGitSha: 'main' }],
    ['an unknown field', { command: 'rm -rf /' }],
  ])('refuses %s', async (_name, patch) => {
    expect(ConversionRequestSchema.safeParse({ ...(await base()), ...patch }).success).toBe(false)
  })
})

describe('result and report', () => {
  const report = {
    contractVersion: '1.0',
    jobId: 'j',
    attemptId: 'a',
    converter: {
      route: 'occt',
      tools: [{ name: 'occt', version: '7.8.1', sha256OrImageDigest: 'sha256:x' }],
    },
    applicationGitSha: 'a'.repeat(40),
    sourceManifestSha256: ZERO,
    outputSha256: { 'master.glb': ZERO },
    resolvedProfile: {},
    appliedTessellation: { linearDeflectionMm: 0.01, angularDeflectionDeg: 5 },
    timing: {
      startedAt: '2026-12-17T00:00:00Z',
      finishedAt: '2026-12-17T00:00:01Z',
      wallTimeMs: 1000,
    },
    resources: { peakMemoryBytes: 1, cpuTimeMs: 1 },
    units: {
      source: { system: 'mm', metresPerUnit: 0.001, evidence: 'file-header' },
      normalizedTo: 'metres-y-up',
      normalizations: [],
    },
    hierarchy: 'source-structure',
    coverage: [],
    dependencies: [],
    dependencyDiscovery: 'direct-references-only',
    budgets: { limits: MASTER_BUDGET, measured: MASTER_BUDGET, exceeded: [] },
    reductions: [],
    warnings: [],
    fidelity: [],
    repeatability: 'unverified',
    safeToReview: true,
    eligibleForPublication: false,
  }
  const output = {
    role: 'master',
    path: 'master.glb',
    bytes: 1,
    sha256: ZERO,
    mediaType: 'model/gltf-binary',
  }

  test('determinism can only be reported as unverified', () => {
    expect(ConversionReportSchema.safeParse(report).success).toBe(true)
    expect(ConversionReportSchema.safeParse({ ...report, repeatability: 'verified' }).success).toBe(
      false,
    )
    expect(
      ConversionReportSchema.safeParse({ ...report, dependencyDiscovery: 'complete' }).success,
    ).toBe(false)
  })

  test('a result is consistent about failure and outputs', () => {
    const ok = { contractVersion: '1.0', status: 'succeeded', outputs: [output], report }
    expect(ConversionResultSchema.safeParse(ok).success).toBe(true)
    const failed = {
      contractVersion: '1.0',
      status: 'failed',
      failure: { code: 'timeout', detail: 'wall time' },
      outputs: [],
      report,
    }
    expect(ConversionResultSchema.safeParse(failed).success).toBe(true)
    expect(ConversionResultSchema.safeParse({ ...failed, failure: undefined }).success).toBe(false)
    expect(ConversionResultSchema.safeParse({ ...failed, outputs: [output] }).success).toBe(false)
    expect(ConversionResultSchema.safeParse({ ...ok, failure: failed.failure }).success).toBe(false)
    expect(
      ConversionResultSchema.safeParse({ ...ok, outputs: [{ ...output, role: 'collider' }] })
        .success,
    ).toBe(false)
    expect(OutputFileSchema.safeParse({ ...output, sha256: 'x' }).success).toBe(false)
  })
})

describe('failure codes', () => {
  // A new code must be placed in a category here, which is how exhaustiveness is enforced.
  const category = {
    contract_version_unsupported: 'request',
    request_invalid: 'request',
    manifest_mismatch: 'input',
    source_budget_exceeded: 'input',
    unsupported_format: 'input',
    capability_unsupported: 'request',
    isolation_unavailable: 'environment',
    converter_crashed: 'converter',
    converter_output_invalid: 'converter',
    resource_budget_exceeded: 'budget',
    resource_limit_exceeded: 'budget',
    timeout: 'budget',
    cancelled: 'orchestrator',
    internal_error: 'adapter',
  } as const satisfies Record<FailureCode, string>

  test('every code has a category and there are no strays', () => {
    expect(Object.keys(category).sort()).toEqual([...FAILURE_CODES].sort())
    expect(FAILURE_CODES).toHaveLength(14)
  })

  test('an unknown code is treated as an internal error', () => {
    for (const code of FAILURE_CODES) expect(toFailureCode(code)).toBe(code)
    expect(toFailureCode('disk_on_fire')).toBe('internal_error')
  })
})

describe('isolation report', () => {
  test('is the shape a worker returns before a job', () => {
    expect(
      IsolationReportSchema.safeParse({
        ok: true,
        checks: [{ name: 'network', passed: true, detail: 'only lo' }],
      }).success,
    ).toBe(true)
    expect(IsolationReportSchema.safeParse({ ok: 'yes', checks: [] }).success).toBe(false)
  })

  test('ok agrees with the checks', () => {
    const failing = { name: 'network', passed: false, detail: 'eth0 is up' }
    const passing = { name: 'network', passed: true, detail: 'only lo' }
    expect(IsolationReportSchema.safeParse({ ok: true, checks: [failing] }).success).toBe(false)
    expect(IsolationReportSchema.safeParse({ ok: true, checks: [] }).success).toBe(false)
    expect(IsolationReportSchema.safeParse({ ok: false, checks: [passing] }).success).toBe(false)
    expect(IsolationReportSchema.safeParse({ ok: false, checks: [failing] }).success).toBe(true)
  })
})

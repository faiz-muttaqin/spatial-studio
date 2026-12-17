import { z } from 'zod'
import { OutputBudgetSchema } from './budgets'
import { CONVERTER_CONTRACT_VERSION, Sha256Schema } from './manifest'

/** Stable strings; a consumer treats an unknown code as `internal_error` (contract §8). */
export const FAILURE_CODES = [
  'contract_version_unsupported',
  'request_invalid',
  'manifest_mismatch',
  'source_budget_exceeded',
  'unsupported_format',
  'capability_unsupported',
  'isolation_unavailable',
  'converter_crashed',
  'converter_output_invalid',
  'resource_budget_exceeded',
  'resource_limit_exceeded',
  'timeout',
  'cancelled',
  'internal_error',
] as const
export const FailureCodeSchema = z.enum(FAILURE_CODES)
export type FailureCode = z.infer<typeof FailureCodeSchema>

export const toFailureCode = (code: string): FailureCode =>
  (FAILURE_CODES as readonly string[]).includes(code) ? (code as FailureCode) : 'internal_error'

export const DependencyStatusSchema = z.strictObject({
  kind: z.enum(['blender-library', 'blender-image', 'dwg-xref']),
  reference: z.string(),
  state: z.enum(['present', 'missing', 'outside-manifest']),
})

const Route = z.enum(['acadrust', 'opencadstudio-step-occt', 'blender', 'occt', 'open3d-tsdf'])

export const FidelityCheckSchema = z.discriminatedUnion('method', [
  z.strictObject({
    method: z.literal('delivery-vs-master-sampled'),
    maxDeviationMm: z.number(),
    p99DeviationMm: z.number(),
  }),
  z.strictObject({ method: z.literal('source-reimport'), details: z.string() }),
  z.strictObject({
    method: z.literal('closed-form-reference'),
    maxDeviationMm: z.number(),
    volumeErrorPct: z.number().nullable(),
  }),
])

export const ConversionReportSchema = z.strictObject({
  contractVersion: z.literal(CONVERTER_CONTRACT_VERSION),
  jobId: z.string(),
  attemptId: z.string(),
  converter: z.strictObject({
    route: Route,
    tools: z.array(
      z.strictObject({ name: z.string(), version: z.string(), sha256OrImageDigest: z.string() }),
    ),
  }),
  applicationGitSha: z.string(),
  sourceManifestSha256: Sha256Schema,
  outputSha256: z.record(z.string(), Sha256Schema),
  resolvedProfile: z.unknown(),
  appliedTessellation: z.strictObject({
    linearDeflectionMm: z.number().nullable(),
    angularDeflectionDeg: z.number().nullable(),
  }),
  timing: z.strictObject({
    startedAt: z.string(),
    finishedAt: z.string(),
    wallTimeMs: z.number().nonnegative(),
  }),
  resources: z.strictObject({
    peakMemoryBytes: z.number().nonnegative(),
    cpuTimeMs: z.number().nonnegative(),
  }),
  units: z.strictObject({
    source: z.strictObject({
      system: z.string(),
      metresPerUnit: z.number().nullable(),
      evidence: z.enum(['file-header', 'override', 'assumed']),
    }),
    normalizedTo: z.literal('metres-y-up'),
    /** Every correction applied; none is silent. */
    normalizations: z.array(z.strictObject({ kind: z.string(), value: z.string() })),
  }),
  hierarchy: z.enum(['none', 'top-level-entities', 'source-structure']),
  coverage: z.array(
    z.strictObject({
      kind: z.string(),
      count: z.number().int().nonnegative(),
      accounting: z.enum(['in-output', 'reported-dropped', 'expected-non-visual', 'unaccounted']),
    }),
  ),
  dependencies: z.array(DependencyStatusSchema),
  /** Direct references only: a link chain that failed when authored leaves no trace in the file. */
  dependencyDiscovery: z.literal('direct-references-only'),
  budgets: z.strictObject({
    limits: OutputBudgetSchema,
    measured: OutputBudgetSchema,
    exceeded: z.array(z.string()),
  }),
  reductions: z.array(
    z.strictObject({
      kind: z.enum(['texture-resize', 'mesh-simplify']),
      ratio: z.number(),
      measuredSampledDeviationMm: z.number().nullable(),
    }),
  ),
  warnings: z.array(
    z.strictObject({
      code: z.string(),
      message: z.string(),
      severity: z.enum(['info', 'review', 'block']),
    }),
  ),
  /** Empty means "not checked". */
  fidelity: z.array(FidelityCheckSchema),
  /** Never 'verified' by an adapter itself (contract §7.3). */
  repeatability: z.literal('unverified'),
  safeToReview: z.boolean(),
  /** An eligibility flag, not an approval: publication is PR #34's explicit action. */
  eligibleForPublication: z.boolean(),
})
export type ConversionReport = z.infer<typeof ConversionReportSchema>

export const OutputFileSchema = z.strictObject({
  // 'collider' is reserved in v1 and never produced.
  role: z.enum(['master', 'delivery-desktop', 'delivery-mobile', 'collider', 'preview', 'report']),
  path: z.string(),
  bytes: z.number().int().nonnegative(),
  sha256: Sha256Schema,
  mediaType: z.string(),
})
export type OutputFile = z.infer<typeof OutputFileSchema>

export const ConversionResultSchema = z
  .strictObject({
    contractVersion: z.literal(CONVERTER_CONTRACT_VERSION),
    status: z.enum(['succeeded', 'review_required', 'failed', 'cancelled']),
    failure: z.strictObject({ code: FailureCodeSchema, detail: z.string().max(4096) }).optional(),
    outputs: z.array(OutputFileSchema),
    report: ConversionReportSchema,
  })
  .superRefine((result, ctx) => {
    const failed = result.status === 'failed' || result.status === 'cancelled'
    if (failed && !result.failure)
      ctx.addIssue({
        code: 'custom',
        path: ['failure'],
        message: `${result.status} needs a failure code`,
      })
    if (failed && result.outputs.length)
      ctx.addIssue({
        code: 'custom',
        path: ['outputs'],
        message: 'a failed attempt publishes no outputs',
      })
    if (!failed && result.failure)
      ctx.addIssue({
        code: 'custom',
        path: ['failure'],
        message: `${result.status} cannot carry a failure`,
      })
    if (result.outputs.some((o) => o.role === 'collider'))
      ctx.addIssue({
        code: 'custom',
        path: ['outputs'],
        message: 'collider outputs are reserved in v1',
      })
  })
export type ConversionResult = z.infer<typeof ConversionResultSchema>

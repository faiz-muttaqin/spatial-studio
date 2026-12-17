/**
 * Runners for tests only. They exercise the supervisor's paths that the refusing runner never
 * reaches (staging, wall time, cancellation, result collection, review). None runs a converter:
 * the canned runner writes a fixture GLB and a valid result itself, and the process runner starts
 * a test script. `selectRunner` never returns either of them, no runtime entry point exports them,
 * and no setting selects them.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type ConversionReport,
  type ConversionRequest,
  type ConversionResult,
  MASTER_BUDGET,
  type OutputBudget,
} from '@pascal-app/core/import-contract'
import { cubeGlb } from '../../review/test-support/models'
import { spawnProcessGroup } from '../../worker/process-group'
import type { AttemptRoots, ConverterRunner, RunningConversion } from '../../worker/runner'

const PASSING = {
  ok: true,
  checks: [
    { name: 'test-only', passed: true, detail: 'test runner; never selected in production' },
  ],
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const ones = Object.fromEntries(Object.keys(MASTER_BUDGET).map((k) => [k, 1])) as OutputBudget

export function cannedReport(
  request: ConversionRequest,
  outputSha256: Record<string, string>,
): ConversionReport {
  const at = new Date(0).toISOString()
  return {
    contractVersion: '1.0',
    jobId: request.jobId,
    attemptId: request.attemptId,
    converter: { route: 'blender', tools: [] },
    applicationGitSha: request.applicationGitSha,
    sourceManifestSha256: request.manifest.manifestSha256,
    outputSha256,
    resolvedProfile: {},
    appliedTessellation: { linearDeflectionMm: null, angularDeflectionDeg: null },
    timing: { startedAt: at, finishedAt: at, wallTimeMs: 1 },
    resources: { peakMemoryBytes: 0, cpuTimeMs: 0 },
    units: {
      source: { system: 'm', metresPerUnit: 1, evidence: 'file-header' },
      normalizedTo: 'metres-y-up',
      normalizations: [],
    },
    hierarchy: 'none',
    coverage: [],
    dependencies: [],
    dependencyDiscovery: 'direct-references-only',
    budgets: { limits: MASTER_BUDGET, measured: ones, exceeded: [] },
    reductions: [],
    warnings: [],
    fidelity: [],
    repeatability: 'unverified',
    safeToReview: true,
    eligibleForPublication: false,
  }
}

export type CannedMode =
  | 'succeed'
  | 'fail'
  | 'crash'
  | 'exit-0-no-result'
  | 'wrong-hash'
  | 'symlink-output'
  | 'logs-over-limit'
  | 'crash-with-garbage'
  | 'result-symlink'
  | 'odd-log-name'
  | 'deep-logs'

/** The master the canned runner writes: a real 1 × 1 × 1 m cube that admission accepts. */
export const MODEL_BYTES = cubeGlb()

/** Writes what a converter would, synchronously, and reports an exit that has already happened. */
export function cannedRunner(
  mode: CannedMode,
  options: {
    outside?: string
    /** The master's bytes instead of `MODEL_BYTES`, e.g. a hostile GLB. */
    model?: Uint8Array
    /** Adds a desktop delivery file, `model-desktop.glb`. */
    delivery?: Uint8Array
  } = {},
): ConverterRunner {
  const model = options.model ?? MODEL_BYTES
  return {
    name: `canned-${mode}`,
    converts: true,
    async preflight() {
      return PASSING
    },
    async start(request: ConversionRequest, roots: AttemptRoots): Promise<RunningConversion> {
      const { attemptRoot } = roots
      writeFileSync(join(attemptRoot, 'scratch', 'intermediate.bin'), 'scratch bytes')
      writeFileSync(join(attemptRoot, 'logs', 'converter.log'), 'converter log\n')
      let code = 0
      if (mode === 'logs-over-limit')
        writeFileSync(join(attemptRoot, 'logs', 'huge.log'), 'x'.repeat(2 * 1024 * 1024))
      if (mode === 'deep-logs') {
        const deep = join(attemptRoot, 'logs', ...Array.from({ length: 10 }, (_, i) => `d${i}`))
        mkdirSync(deep, { recursive: true })
        writeFileSync(join(deep, 'deep.log'), 'deep')
      }
      if (mode === 'odd-log-name') writeFileSync(join(attemptRoot, 'logs', 'a\\b.log'), 'odd')
      if (mode === 'crash-with-garbage') {
        writeFileSync(join(attemptRoot, 'result.json'), '{"status": "succeeded", truncated')
        return { exited: Promise.resolve({ code: null, signal: 'SIGSEGV' }), kill: async () => {} }
      }
      if (mode === 'result-symlink') {
        symlinkSync(options.outside!, join(attemptRoot, 'result.json'))
        return { exited: Promise.resolve({ code: 0, signal: null }), kill: async () => {} }
      }
      if (mode === 'symlink-output')
        symlinkSync(options.outside!, join(attemptRoot, 'output', 'model.glb'))
      else if (mode !== 'crash' && mode !== 'exit-0-no-result') {
        writeFileSync(join(attemptRoot, 'output', 'model.glb'), model)
        if (options.delivery)
          writeFileSync(join(attemptRoot, 'output', 'model-desktop.glb'), options.delivery)
      }
      const hash = mode === 'wrong-hash' ? 'f'.repeat(64) : sha256(model)
      const delivery = options.delivery && {
        role: 'delivery-desktop' as const,
        path: 'model-desktop.glb',
        bytes: options.delivery.byteLength,
        sha256: sha256(options.delivery),
        mediaType: 'model/gltf-binary',
      }
      let result: ConversionResult | null = null
      if (mode === 'fail')
        result = {
          contractVersion: '1.0',
          status: 'failed',
          failure: { code: 'unsupported_format', detail: 'not a format this route reads' },
          outputs: [],
          report: cannedReport(request, {}),
        }
      else if (mode !== 'crash' && mode !== 'exit-0-no-result')
        result = {
          contractVersion: '1.0',
          status: 'succeeded',
          outputs: [
            {
              role: 'master',
              path: 'model.glb',
              bytes: model.byteLength,
              sha256: hash,
              mediaType: 'model/gltf-binary',
            },
            ...(delivery ? [delivery] : []),
          ],
          report: cannedReport(request, {
            'model.glb': hash,
            ...(delivery ? { [delivery.path]: delivery.sha256 } : {}),
          }),
        }
      if (mode === 'crash') code = 1
      if (result) {
        writeFileSync(join(attemptRoot, '.result.json.partial'), JSON.stringify(result))
        renameSync(join(attemptRoot, '.result.json.partial'), join(attemptRoot, 'result.json'))
      }
      return { exited: Promise.resolve({ code, signal: null }), kill: async () => {} }
    },
  }
}

/** Starts `script` (a Bun script taking the attempt root) as its own process group. */
export function processRunner(script: string): ConverterRunner {
  return {
    name: 'test-process',
    converts: true,
    async preflight() {
      return PASSING
    },
    async start(_request: ConversionRequest, roots: AttemptRoots) {
      return spawnProcessGroup([process.execPath, script, roots.attemptRoot], {
        cwd: join(roots.attemptRoot, 'scratch'),
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      })
    },
  }
}

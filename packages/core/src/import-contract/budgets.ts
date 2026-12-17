import { z } from 'zod'

/**
 * Budgets, profiles' ceilings and process limits of converter contract v1.0
 * (docs/spatial-studio/MODEL-IMPORT-CONVERTER-CONTRACT.md §5 and §6). Every ceiling is hard:
 * exceeding one fails the attempt, it never loosens a tessellation or decimates silently.
 */

const MiB = 1024 * 1024
const count = z.number().int().positive()

export const OutputBudgetSchema = z.strictObject({
  maxBytes: count,
  maxTriangles: count,
  maxNodes: count,
  maxPrimitives: count,
  maxMaterials: count,
  maxImageSidePx: count,
  maxTotalImagePixels: count,
  maxDecodedTextureBytes: count,
  /** Contract §5.2.1: every accessor the file uses, at its stored width. */
  maxDecodedAccessorBytes: count,
  /** Contract §5.2.1, loader allocation gate: channels over every animation. */
  maxAnimationChannels: count,
  /**
   * Contract §5.2.1, loader allocation gate: the declared accessors plus every copy three's
   * GLTFLoader makes while loading (the BIN chunk, each loaded bufferView whole, a Float32Array per
   * channel for a normalized output, skin matrices). Never smaller than the decoded accessor bytes.
   */
  maxLoaderArrayBytes: count,
})
export type OutputBudget = z.infer<typeof OutputBudgetSchema>

export const MASTER_BUDGET: OutputBudget = {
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

export const DESKTOP_DELIVERY_BUDGET: OutputBudget = {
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
}

/** Every figure in this tier is unverified: no real-device test was run. */
export const MOBILE_DELIVERY_BUDGET: OutputBudget = {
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
}

export type DeliveryTier = 'desktop' | 'mobile'
export const DELIVERY_BUDGETS: Record<DeliveryTier, OutputBudget> = {
  desktop: DESKTOP_DELIVERY_BUDGET,
  mobile: MOBILE_DELIVERY_BUDGET,
}

/** Checked on the manifest, before any parsing (contract §5.1). */
export const SOURCE_LIMITS = {
  maxBytesPerFile: 64 * MiB,
  maxBytesPerBundle: 128 * MiB,
  maxFiles: 64,
} as const

/** Contract maxima for the process envelope. Callers may only lower them. */
export const PROCESS_LIMIT_MAXIMA = {
  memoryBytes: 2 * 1024 * MiB,
  wallTimeMs: 300_000,
  cpuTimeMs: 600_000,
  maxProcesses: 128,
  scratchBytes: 1024 * MiB,
  outputBytes: 80 * MiB,
  logBytes: 1 * MiB,
  openFiles: 1024,
} as const

export const ProcessLimitsSchema = z.strictObject({
  memoryBytes: count.max(PROCESS_LIMIT_MAXIMA.memoryBytes),
  wallTimeMs: count.max(PROCESS_LIMIT_MAXIMA.wallTimeMs),
  cpuTimeMs: count.max(PROCESS_LIMIT_MAXIMA.cpuTimeMs),
  maxProcesses: count.max(PROCESS_LIMIT_MAXIMA.maxProcesses),
  scratchBytes: count.max(PROCESS_LIMIT_MAXIMA.scratchBytes),
  outputBytes: count.max(PROCESS_LIMIT_MAXIMA.outputBytes),
  logBytes: count.max(PROCESS_LIMIT_MAXIMA.logBytes),
  openFiles: count.max(PROCESS_LIMIT_MAXIMA.openFiles),
})
export type ProcessLimits = z.infer<typeof ProcessLimitsSchema>

/** Every dimension of `measured` above its ceiling in `limits`, with both numbers. */
export function exceededBudgets(
  limits: OutputBudget,
  measured: OutputBudget,
): { dimension: keyof OutputBudget; measured: number; allowed: number }[] {
  return (Object.keys(limits) as (keyof OutputBudget)[])
    .filter((k) => measured[k] > limits[k])
    .map((k) => ({ dimension: k, measured: measured[k], allowed: limits[k] }))
}

export type SourceTotals = { entries: readonly { bytes: number }[] }

/** The source ceilings a manifest breaks, if any (`source_budget_exceeded`). */
export function exceededSourceLimits(manifest: SourceTotals): string[] {
  const out: string[] = []
  if (manifest.entries.length > SOURCE_LIMITS.maxFiles)
    out.push(`files: ${manifest.entries.length} > ${SOURCE_LIMITS.maxFiles}`)
  const total = manifest.entries.reduce((sum, f) => sum + f.bytes, 0)
  if (total > SOURCE_LIMITS.maxBytesPerBundle)
    out.push(`bundleBytes: ${total} > ${SOURCE_LIMITS.maxBytesPerBundle}`)
  for (const f of manifest.entries)
    if (f.bytes > SOURCE_LIMITS.maxBytesPerFile)
      out.push(`fileBytes: ${f.bytes} > ${SOURCE_LIMITS.maxBytesPerFile}`)
  return out
}

import { z } from 'zod'
import { collisionKey, compareUtf8, manifestPathProblem } from './paths'

export const MAX_MANIFEST_ENTRIES = 4096

/** Major numbers break consumers; minor numbers only add (contract §2). */
export const CONVERTER_CONTRACT_VERSION = '1.0' as const

export const isSupportedContractVersion = (version: string) =>
  version.split('.')[0] === CONVERTER_CONTRACT_VERSION.split('.')[0]

export const Sha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'expected 64 lowercase hex characters')

export const ManifestEntrySchema = z.strictObject({
  path: z.string(),
  role: z.enum(['primary', 'dependency']),
  bytes: z.number().int().nonnegative(),
  sha256: Sha256Schema,
})
export type ManifestEntry = z.infer<typeof ManifestEntrySchema>

export const SourceManifestSchema = z
  .strictObject({
    manifestVersion: z.literal(1),
    // A bound on parsing only: the 64-file ceiling is reported as source_budget_exceeded.
    entries: z.array(ManifestEntrySchema).min(1).max(MAX_MANIFEST_ENTRIES),
    manifestSha256: Sha256Schema,
  })
  .superRefine((manifest, ctx) => {
    const issue = (message: string, i?: number) =>
      ctx.addIssue({
        code: 'custom',
        message,
        path: i === undefined ? ['entries'] : ['entries', i],
      })
    const seen = new Map<string, string>()
    manifest.entries.forEach((entry, i) => {
      const problem = manifestPathProblem(entry.path)
      if (problem) issue(`path ${JSON.stringify(entry.path)}: ${problem}`, i)
      const previous = manifest.entries[i - 1]
      if (previous && compareUtf8(previous.path, entry.path) >= 0)
        issue('entries must be sorted by path in UTF-8 byte order, without duplicates', i)
      const key = collisionKey(entry.path)
      const other = seen.get(key)
      if (other !== undefined && other !== entry.path)
        issue(`path collides with ${JSON.stringify(other)} on a case-insensitive filesystem`, i)
      seen.set(key, entry.path)
    })
    const primaries = manifest.entries.filter((e) => e.role === 'primary').length
    if (primaries !== 1) issue(`exactly one entry must have role "primary", found ${primaries}`)
  })
export type SourceManifest = z.infer<typeof SourceManifestSchema>

type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

/**
 * RFC 8785 (JSON Canonicalization Scheme) for the values a manifest holds: strings, integers,
 * booleans, null, arrays and plain objects. Keys sort by UTF-16 code units; strings and integers
 * serialise exactly as ECMAScript does, which is what the RFC specifies. Anything else is a bug in
 * the caller, so it throws instead of guessing.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value))
      throw new Error(`canonicalJson: ${value} is not a safe integer`)
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${(value as Json[]).map(canonicalJson).join(',')}]`
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(object[k])}`)
      .join(',')}}`
  }
  throw new Error(`canonicalJson: unsupported ${typeof value}`)
}

export const manifestCanonicalForm = (
  manifest: Pick<SourceManifest, 'manifestVersion' | 'entries'>,
) => canonicalJson({ manifestVersion: manifest.manifestVersion, entries: manifest.entries })

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')

export async function computeManifestSha256(
  manifest: Pick<SourceManifest, 'manifestVersion' | 'entries'>,
): Promise<string> {
  const bytes = new TextEncoder().encode(manifestCanonicalForm(manifest))
  return hex(await crypto.subtle.digest('SHA-256', bytes))
}

/** The first check an adapter makes after the contract major: the manifest's own hash. */
export async function manifestHashMatches(manifest: SourceManifest): Promise<boolean> {
  return (await computeManifestSha256(manifest)) === manifest.manifestSha256
}

/** Sorts the entries, computes the hash and validates the result. Used by the orchestrator. */
export async function createManifest(entries: readonly ManifestEntry[]): Promise<SourceManifest> {
  const sorted = [...entries].sort((a, b) => compareUtf8(a.path, b.path))
  const base = { manifestVersion: 1 as const, entries: sorted }
  return SourceManifestSchema.parse({ ...base, manifestSha256: await computeManifestSha256(base) })
}

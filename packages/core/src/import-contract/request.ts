import { z } from 'zod'
import { ProcessLimitsSchema } from './budgets'
import { CONVERTER_CONTRACT_VERSION, SourceManifestSchema } from './manifest'
import { ProfileSelectionSchema } from './profiles'

/** Opaque identifiers chosen by the caller; limited so they are safe wherever they are echoed. */
const Identifier = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

export const RouteSchema = z.enum(['auto', 'acadrust', 'opencadstudio-step-occt'])
export type Route = z.infer<typeof RouteSchema>

/** What a deployment can decode; gates Draco, which is not offered in v1 (contract §5.3). */
export const DeploymentCapabilitiesSchema = z.strictObject({
  selfHostedViewerDecoders: z.boolean(),
})
export type DeploymentCapabilities = z.infer<typeof DeploymentCapabilitiesSchema>

export const ConversionRequestSchema = z.strictObject({
  contractVersion: z.literal(CONVERTER_CONTRACT_VERSION),
  jobId: Identifier,
  attemptId: Identifier,
  manifest: SourceManifestSchema,
  route: RouteSchema,
  profile: ProfileSelectionSchema,
  options: z
    .strictObject({
      sourceUnits: z.enum(['mm', 'cm', 'm', 'in', 'ft']).optional(),
      hiddenObjects: z.enum(['include', 'exclude']).optional(),
      hierarchy: z.enum(['flat', 'by-entity']).optional(),
    })
    .optional(),
  limits: ProcessLimitsSchema,
  capabilities: DeploymentCapabilitiesSchema,
  applicationGitSha: z.string().regex(/^[0-9a-f]{40}$/),
})
export type ConversionRequest = z.infer<typeof ConversionRequestSchema>

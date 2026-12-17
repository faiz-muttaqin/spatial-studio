import { z } from 'zod'
import {
  DELIVERY_BUDGETS,
  type DeliveryTier,
  MASTER_BUDGET,
  type OutputBudget,
  OutputBudgetSchema,
} from './budgets'

/**
 * Profiles are named, versioned bundles of numbers (contract §5.3). Tessellation values are
 * *requests* passed to the mesher, not error bounds: the measured maximum deviation at the
 * 0.1 mm / 20° request was 0.203 mm.
 */
export const ProfileIdSchema = z.enum(['preserve-detail', 'balanced', 'lightweight-mobile'])
export type ProfileId = z.infer<typeof ProfileIdSchema>

export const MIN_LINEAR_DEFLECTION_MM = 0.005

export const TessellationSchema = z.strictObject({
  linearDeflectionMm: z.number().min(MIN_LINEAR_DEFLECTION_MM).finite(),
  angularDeflectionDeg: z.number().positive().max(90),
})
export type Tessellation = z.infer<typeof TessellationSchema>

const withinCeilings = (budget: OutputBudget, ceilings: OutputBudget) =>
  (Object.keys(ceilings) as (keyof OutputBudget)[]).every((k) => budget[k] <= ceilings[k])

export const CustomProfileSchema = z
  .strictObject({
    id: z.literal('custom'),
    tessellation: TessellationSchema,
    master: OutputBudgetSchema,
    delivery: z
      .strictObject({ tier: z.enum(['desktop', 'mobile']), budget: OutputBudgetSchema })
      .optional(),
    compression: z.enum(['none', 'quantize']),
    reduction: z.enum(['forbidden', 'allowed-and-reported']),
  })
  .superRefine((profile, ctx) => {
    for (const [path, budget] of [
      [['master'], profile.master],
      [['delivery', 'budget'], profile.delivery?.budget],
    ] as const)
      if (budget && budget.maxLoaderArrayBytes < budget.maxDecodedAccessorBytes)
        ctx.addIssue({
          code: 'custom',
          path: [...path, 'maxLoaderArrayBytes'],
          message: 'the loader array ceiling cannot be below the decoded accessor ceiling',
        })
    if (!withinCeilings(profile.master, MASTER_BUDGET))
      ctx.addIssue({
        code: 'custom',
        path: ['master'],
        message: 'a ceiling is above the master maximum',
      })
    if (
      profile.delivery &&
      !withinCeilings(profile.delivery.budget, DELIVERY_BUDGETS[profile.delivery.tier])
    )
      ctx.addIssue({
        code: 'custom',
        path: ['delivery', 'budget'],
        message: `a ceiling is above the ${profile.delivery.tier} maximum`,
      })
  })
export type CustomProfile = z.infer<typeof CustomProfileSchema>

export const ProfileSelectionSchema = z.union([ProfileIdSchema, CustomProfileSchema])
export type ProfileSelection = z.infer<typeof ProfileSelectionSchema>

export interface ResolvedProfile {
  readonly id: ProfileId | 'custom'
  readonly master: { readonly budget: OutputBudget; readonly tessellation: Tessellation }
  readonly delivery?: {
    readonly tier: DeliveryTier
    readonly budget: OutputBudget
    readonly tessellation: Tessellation
  }
  readonly compression: 'none' | 'quantize'
  readonly reduction: 'forbidden' | 'allowed-and-reported'
}

const FINE: Tessellation = { linearDeflectionMm: 0.01, angularDeflectionDeg: 5 }

const NAMED: Record<ProfileId, ResolvedProfile> = {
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

/** The exact numbers a report echoes, so it stays self-describing. */
export function resolveProfile(selection: ProfileSelection): ResolvedProfile {
  if (typeof selection === 'string') return NAMED[selection]
  return {
    id: 'custom',
    master: { budget: selection.master, tessellation: selection.tessellation },
    delivery: selection.delivery && { ...selection.delivery, tessellation: selection.tessellation },
    compression: selection.compression,
    reduction: selection.reduction,
  }
}

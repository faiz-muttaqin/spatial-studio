import { z } from 'zod'

/**
 * The result of the isolation self-check a worker runs before every job (contract §9). A job must
 * not start unless `ok` is true. This is only the shape; no code here runs a converter.
 */
export const IsolationReportSchema = z.strictObject({
  ok: z.boolean(),
  checks: z.array(z.strictObject({ name: z.string(), passed: z.boolean(), detail: z.string() })),
})
export type IsolationReport = z.infer<typeof IsolationReportSchema>

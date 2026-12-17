import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import {
  type OutputBudget,
  OutputBudgetSchema,
  type OutputFile,
  Sha256Schema,
} from '@pascal-app/core/import-contract'
import { z } from 'zod'
import { attemptDir, IMPORT_LIMITS } from '../contract'
import { insideRealDirectories, lstatOrNull, newTally, removeManaged } from '../queue/safe-fs'
import { attemptFileKey, type ImportFileRow, type RecordedFile } from '../queue/store'
import { readBounded } from '../worker/attempt'
import { admitModels, isModelRole, MODEL_ROLES, type ModelOutput, type Refusal } from './admission'
import {
  DEFAULT_PREVIEW_TIMEOUT_MS,
  drawPreview,
  PREVIEW_MISSING,
  type PreviewRenderer,
} from './preview'

/** The review record, written by the server beside `result.json` once the converter has stopped. */
export const REVIEW_FILE = 'review.json'
/** Previews, by the model's SHA-256: `previews/<sha256>.png`. */
export const PREVIEW_DIR = 'previews'

const Vec3 = z.tuple([z.number(), z.number(), z.number()])
/** What admission measured, on the budget's dimensions; a count can be zero, unlike a ceiling. */
const Measured = z.strictObject(
  Object.fromEntries(
    Object.keys(OutputBudgetSchema.shape).map((k) => [k, z.number().int().nonnegative()]),
  ) as Record<keyof OutputBudget, z.ZodNumber>,
)

export const ReviewRecordSchema = z.strictObject({
  version: z.literal(1),
  models: z
    .array(
      z.strictObject({
        /** Below the attempt's `output/`. */
        path: z.string(),
        role: z.enum(MODEL_ROLES),
        bytes: z.number().int().positive(),
        sha256: Sha256Schema,
        publishes: z.boolean(),
        measured: Measured,
        bounds: z.strictObject({ min: Vec3, max: Vec3 }),
        preview: z.discriminatedUnion('state', [
          z.strictObject({
            state: z.literal('ready'),
            /** Relative to the attempt directory. */
            path: z.string(),
            bytes: z.number().int().positive(),
            sha256: Sha256Schema,
          }),
          z.strictObject({
            state: z.literal('missing'),
            reason: z.enum(PREVIEW_MISSING),
            detail: z.string().max(300),
          }),
        ]),
      }),
    )
    .min(1)
    .max(2),
})
export type ReviewRecord = z.infer<typeof ReviewRecordSchema>

export interface ReviewOptions {
  /** Draws the previews; without one every preview is recorded missing. */
  preview?: PreviewRenderer
  previewTimeoutMs?: number
  /** The attempt's: a cancel, a lost lease or a shutdown stops a preview being drawn. */
  signal?: AbortSignal
}

const errno = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? String(error)

/**
 * Replaces whatever is at `path` with nothing: the converter could write anywhere in its attempt
 * directory until it stopped, so a name the server writes is cleared first, without following links.
 */
function clear(root: string, path: string): void {
  if (!lstatOrNull(path)) return
  const tally = newTally()
  removeManaged(root, path, tally)
  if (tally.errors.length || lstatOrNull(path))
    throw new Error(
      `${path.slice(root.length + 1)} could not be cleared: ${tally.errors.join('; ')}`,
    )
}

/**
 * Reviews an attempt whose converter has stopped and whose `result.json` and outputs were checked
 * against the disk: reads each model output once, admits them (`admitModels`), draws a preview of
 * each, and writes `review.json`, all inside the attempt directory. Returns the files to record
 * with the attempt (`previews/*.png` and `review.json`), or the refusal that fails it. A preview
 * that cannot be drawn or stored is recorded missing, with its reason, and never fails the attempt.
 */
export async function reviewOutputs(
  root: string,
  attemptRoot: string,
  outputs: readonly OutputFile[],
  options: ReviewOptions = {},
): Promise<{ ok: true; files: RecordedFile[] } | ({ ok: false } & Refusal)> {
  const models: ModelOutput[] = []
  for (const output of outputs) {
    if (!isModelRole(output.role)) continue
    if (output.bytes > IMPORT_LIMITS.maxFileBytes)
      return {
        ok: false,
        code: 'resource_budget_exceeded',
        detail: `output ${output.path} (${output.role}) is ${output.bytes} bytes; at most ${IMPORT_LIMITS.maxFileBytes} are admitted`,
      }
    const read = await readBounded(
      root,
      `${attemptRoot}/output/${output.path}`,
      IMPORT_LIMITS.maxFileBytes,
    )
    if (!read || read.sha256 !== output.sha256)
      return {
        ok: false,
        code: 'converter_output_invalid',
        detail: `output ${output.path} changed after it was checked`,
      }
    models.push({
      path: output.path,
      role: output.role,
      mediaType: output.mediaType,
      data: read.data,
      sha256: read.sha256,
    })
  }
  const admitted = admitModels(models)
  if (!admitted.ok) return admitted

  const signal = options.signal ?? new AbortController().signal
  const files: RecordedFile[] = []
  const drawn = new Map<string, ReviewRecord['models'][number]['preview']>()
  let directoryReady = false
  for (const model of admitted.models) {
    if (drawn.has(model.sha256)) continue
    const data = models.find((m) => m.sha256 === model.sha256)!.data
    const preview = await drawPreview(
      options.preview,
      { name: model.path, sha256: model.sha256, data, bounds: model.bounds },
      signal,
      options.previewTimeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS,
    )
    if (preview.state === 'missing') {
      drawn.set(model.sha256, preview)
      continue
    }
    const relativePath = `${PREVIEW_DIR}/${model.sha256}.png`
    try {
      const dir = `${attemptRoot}/${PREVIEW_DIR}`
      if (!directoryReady) {
        clear(root, dir)
        mkdirSync(dir, { mode: 0o750 })
        directoryReady = true
      }
      if (!insideRealDirectories(root, `${attemptRoot}/${relativePath}`))
        throw new Error('the previews directory is reached through a link')
      writeFileSync(`${attemptRoot}/${relativePath}`, preview.png, { flag: 'wx', mode: 0o440 })
    } catch (error) {
      drawn.set(model.sha256, {
        state: 'missing',
        reason: 'render_failed',
        detail: `the preview could not be stored: ${errno(error)}`.slice(0, 300),
      })
      continue
    }
    const bytes = preview.png.byteLength
    files.push({ role: 'preview', relativePath, bytes, sha256: preview.sha256 })
    drawn.set(model.sha256, { state: 'ready', path: relativePath, bytes, sha256: preview.sha256 })
  }

  const record: ReviewRecord = {
    version: 1,
    models: admitted.models.map((model) => ({
      path: model.path,
      role: model.role,
      bytes: model.bytes,
      sha256: model.sha256,
      publishes: model.publishes,
      measured: model.measured,
      bounds: model.bounds,
      preview: drawn.get(model.sha256)!,
    })),
  }
  const text = `${JSON.stringify(ReviewRecordSchema.parse(record))}\n`
  const path = `${attemptRoot}/${REVIEW_FILE}`
  clear(root, path)
  writeFileSync(path, text, { flag: 'wx', mode: 0o440 })
  files.push({
    role: 'report',
    relativePath: REVIEW_FILE,
    bytes: Buffer.byteLength(text),
    sha256: createHash('sha256').update(text).digest('hex'),
  })
  return { ok: true, files }
}

/** `review.json` is a few hundred bytes; anything this large is not one. */
const MAX_REVIEW_BYTES = 64 * 1024

/**
 * An attempt's review record, read back from its recorded file: the row must be `present`, the
 * bytes must hash to what was recorded, and they must parse. Null otherwise (never written, or
 * released by retention, or changed on disk).
 */
export async function readReviewRecord(
  root: string,
  jobId: string,
  attemptId: string,
  files: readonly ImportFileRow[],
): Promise<ReviewRecord | null> {
  const row = files.find(
    (f) =>
      f.attempt_id === attemptId &&
      f.state === 'present' &&
      f.manifest_path === attemptFileKey(attemptId, REVIEW_FILE),
  )
  if (!row) return null
  const read = await readBounded(
    root,
    `${attemptDir(root, jobId, attemptId)}/${REVIEW_FILE}`,
    MAX_REVIEW_BYTES,
  )
  if (!read || read.sha256 !== row.sha256) return null
  try {
    const parsed = ReviewRecordSchema.safeParse(JSON.parse(read.data.toString('utf8')))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

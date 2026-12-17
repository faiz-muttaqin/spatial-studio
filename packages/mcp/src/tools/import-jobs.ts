import type { McpServer, ServerContext } from '@modelcontextprotocol/server'
import { ProfileIdSchema, Sha256Schema } from '@pascal-app/core/import-contract'
import { z } from 'zod'
import { IMPORT_LIMITS, type JobState } from '../imports/contract'
import type {
  ImportJobView,
  ImportPrincipal,
  ImportUploadStore,
  IssuedUpload,
  UploadFailure,
} from '../imports/upload'
import {
  ADDITIVE_TOOL_ANNOTATIONS,
  DESTRUCTIVE_TOOL_ANNOTATIONS,
  READ_ONLY_TOOL_ANNOTATIONS,
} from './annotations'
import { toolError } from './errors'
import { EDITOR_URL_VARIABLE, editorAddress, uploadCommand, uploadUrl } from './import-upload-url'

/**
 * Model import over MCP: the control plane only. A job is declared here and each file's bytes go
 * to the editor's upload route over HTTPS, sent by the agent from where the file is; nothing of a
 * file passes through MCP. These tools call the same `ImportUploadStore` as the editor's
 * `/api/imports` routes, on the same database, so a job is the same job on either side.
 *
 * MCP-only: the hosted chat cannot send a file's bytes, and a person uses the editor's import.
 */
export type ImportToolsHost = {
  /** The upload store on the editor's database; a failed open is retried on the next call. */
  store: () => Promise<ImportUploadStore>
  /** Recorded on each job this server declares; this deployment has one admin, so not enforced. */
  principal: ImportPrincipal
  /** Read for `PASCAL_PUBLIC_URL` and `PASCAL_EDITOR_ORIGIN`; `process.env` when omitted. */
  env?: Readonly<Record<string, string | undefined>>
}

const DEFAULT_PROFILE = 'balanced' satisfies z.infer<typeof ProfileIdSchema>
const TOKEN_MINUTES = IMPORT_LIMITS.uploadTokenTtlMs / 60_000
const MAX_MIB = IMPORT_LIMITS.maxJobBytes / (1024 * 1024)

const QUEUED =
  'A queued job is processed only while the editor runs the import worker, and it stays `queued` without one, so do not wait on it for long. Conversion is not enabled yet: the worker ends a queued job `failed` with `isolation_unavailable`. A queued job cannot be cancelled here.'

const UPLOAD_FIELDS =
  "Per file: `uploadId`, `fileId`, `path`, `role`, `bytes`, `token` (the upload capability, shown only in this answer), `expiresAt`, `url` (the editor's PUT address; a path, with a `note`, when this server does not know the editor's address) and `curl` (a command that sends the file, for curl 7.76 or later; the capability is in its arguments, so local `ps` and shell history can show it until it is used or expires)."

const STORE_REFUSALS = 'imports_unavailable, import_failed'

const JobIdSchema = z.string().max(64).describe('The job id create_import_job returned.')

const FileSchema = z.strictObject({
  path: z
    .string()
    .max(4096)
    .describe(
      'Relative path, forward slashes, no `..`; unique in the job (case-insensitive). A dependency keeps the path the primary file refers to it by.',
    ),
  role: z
    .enum(['primary', 'dependency'])
    .describe('`primary` for the model itself (exactly one), `dependency` for a file it needs.'),
  bytes: z.number().int().nonnegative().describe('The exact size of the file in bytes.'),
  sha256: Sha256Schema.optional().describe(
    'Optional SHA-256 (64 lowercase hex): a body that does not match it is refused.',
  ),
})

const createImportJobInput = {
  files: z
    .array(FileSchema)
    .min(1)
    .max(IMPORT_LIMITS.maxFilesPerJob)
    .describe(`The files to send, at most ${IMPORT_LIMITS.maxFilesPerJob}.`),
  profile: ProfileIdSchema.optional().describe(
    `A named conversion profile (default \`${DEFAULT_PROFILE}\`).`,
  ),
}

const reissueImportUploadInput = {
  jobId: JobIdSchema,
  fileId: z.string().max(64).describe('The file id from create_import_job or get_import_job.'),
}

const iso = (ms: number) => new Date(ms).toISOString()

function result<T extends Record<string, unknown>>(value: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: value,
  }
}

type ToolAnswer = ReturnType<typeof result> | ReturnType<typeof toolError>

/**
 * What the store threw, by its errno-style code only: the message can name the database's path or
 * the job's folders.
 */
function failed(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code
  return toolError('The import store could not complete the request.', {
    code: 'import_failed',
    ...(typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? { reason: code } : {}),
  })
}

/** The store's refusal, with the code the editor's HTTP routes answer for the same input. */
function refusal(failure: UploadFailure, missing = 'No import job has that id.') {
  const extra: Record<string, unknown> = { code: failure.code }
  switch (failure.code) {
    case 'not_found':
      return toolError(missing, extra)
    case 'not_cancellable':
      return toolError(
        `The job is ${failure.detail}: only a job still uploading or validating can be cancelled.`,
        { ...extra, state: failure.detail },
      )
    case 'job_not_uploading':
      return toolError(
        `The job is ${failure.detail ?? 'no longer uploading'}: it takes no more files.`,
        failure.detail ? { ...extra, state: failure.detail } : extra,
      )
    case 'file_present':
      return toolError('That file has already arrived; it needs no new capability.', extra)
    case 'upload_in_progress':
      return toolError(
        'A body for that file is still arriving; wait for it to end, then check get_import_job.',
        extra,
      )
    case 'too_many_jobs':
      return toolError(failure.detail ?? 'Too many jobs are taking files.', {
        ...extra,
        retryAfterSeconds: 60,
      })
    default:
      return toolError(failure.detail ?? failure.code, extra)
  }
}

function issuedUpload(address: string | null, upload: IssuedUpload) {
  return {
    uploadId: upload.uploadId,
    fileId: upload.fileId,
    path: upload.path,
    role: upload.role,
    bytes: upload.bytes,
    token: upload.token,
    expiresAt: iso(upload.expiresAt),
    url: uploadUrl(address, upload.uploadId),
    curl: uploadCommand(address, upload),
  }
}

function addressNote(address: string | null): { note?: string } {
  if (address !== null) return {}
  return {
    note: `This server does not know the editor's address, so \`url\` is a path: prefix it with the address the editor is opened at, or set ${EDITOR_URL_VARIABLE} to that address (for example https://studio.example.com) before running \`curl\`.`,
  }
}

const SEND_FILES = `Run each \`curl\` from the folder the paths are relative to (or change its path). A capability works once, for ${TOKEN_MINUTES} minutes, for exactly its file's declared bytes; a body that fails needs reissue_import_upload. When the last file arrives the job goes to \`validating\` and then \`queued\`: follow it with get_import_job.`

const NEXT: Partial<Record<JobState, string>> = {
  uploading:
    'Send each file whose state is `staging` with its `curl`, unless its upload is `receiving` (a body is arriving). A file whose upload `failed` or was `cancelled`, or whose capability expired or was lost, needs reissue_import_upload.',
  validating: 'Every file has arrived and is being checked; call again in a few seconds.',
  queued: QUEUED,
  failed: '`error.code` says why. To import the files again, declare a new job.',
  cancelled:
    'The job was cancelled and the files it received deleted. Declare a new job to import again.',
  expired: 'The job expired before all its files arrived. Declare a new job to import again.',
}

const DETAIL_CHARS = 300

/**
 * An error's detail as the agent sees it. The upload writes none with a path, but the queue and the
 * worker write their own: an absolute path is masked and the length bounded, whoever wrote it.
 */
function errorView(error: ImportJobView['error']) {
  if (!error) return null
  const detail = error.detail
    ?.replace(/(^|[\s'"(=:])(?:[A-Za-z]:[\\/]|\/)[^\s'")]*/g, '$1<path>')
    .slice(0, DETAIL_CHARS)
  return { code: error.code, detail: detail ?? null }
}

/** Bounded metadata: no token, no disk path, no bytes. */
function jobView(job: ImportJobView) {
  const next = NEXT[job.state]
  return {
    job: {
      id: job.id,
      state: job.state,
      profile: job.profile,
      error: errorView(job.error),
      manifestSha256: job.manifestSha256,
      createdAt: iso(job.createdAt),
      updatedAt: iso(job.updatedAt),
      expiresAt: job.expiresAt === null ? null : iso(job.expiresAt),
      files: job.files.map((file) => ({
        id: file.id,
        path: file.path,
        role: file.role,
        bytes: file.bytes,
        state: file.state,
        sha256: file.sha256,
        upload: file.upload && {
          id: file.upload.id,
          state: file.upload.state,
          receivedBytes: file.upload.receivedBytes,
          expiresAt: iso(file.upload.expiresAt),
        },
      })),
    },
    ...(next ? { next } : {}),
  }
}

export function registerImportTools(server: McpServer, host: ImportToolsHost): void {
  const env = host.env ?? process.env
  const withStore = async (
    work: (store: ImportUploadStore) => ToolAnswer | Promise<ToolAnswer>,
  ): Promise<ToolAnswer> => {
    let store: ImportUploadStore
    try {
      store = await host.store()
    } catch {
      // The reason can name the database's path; the code is enough for the agent.
      return toolError('The import store could not be opened on this server.', {
        code: 'imports_unavailable',
      })
    }
    try {
      return await work(store)
    } catch (error) {
      return failed(error)
    }
  }
  const addressFor = (ctx: ServerContext) => editorAddress(env, ctx.http?.req)

  server.registerTool(
    'create_import_job',
    {
      title: 'Create import job',
      description: `Declare a model import and get a single-use upload capability per file: the job id and, per file, the editor's PUT url, the capability (shown only here) and a ready curl command. MCP carries no file bytes: the agent runs each curl where the file is. ${UPLOAD_FIELDS} Each capability works once, for ${TOKEN_MINUTES} minutes, for exactly its file's declared bytes; a body that fails needs reissue_import_upload. At most ${IMPORT_LIMITS.maxFilesPerJob} files and ${MAX_MIB} MiB per file and in all. When the last file arrives the job goes to \`validating\`, then \`queued\`; follow it with get_import_job. ${QUEUED} Refusals, as the editor's import route answers them: invalid_path, path_collision, primary_count, file_too_large, job_too_large, too_many_jobs (retry after a minute); and ${STORE_REFUSALS}. A malformed call, more than ${IMPORT_LIMITS.maxFilesPerJob} files included, is invalid_input.`,
      inputSchema: z.strictObject(createImportJobInput),
      annotations: ADDITIVE_TOOL_ANNOTATIONS,
    },
    (args, ctx) =>
      withStore(async (store) => {
        const profile = args.profile ?? DEFAULT_PROFILE
        const created = await store.createImportJob({
          principal: host.principal,
          profile,
          files: args.files,
        })
        if (!created.ok) return refusal(created)
        const address = addressFor(ctx)
        return result({
          job: { ...created.job, profile, expiresAt: iso(created.job.expiresAt) },
          uploads: created.uploads.map((upload) => issuedUpload(address, upload)),
          ...addressNote(address),
          next: SEND_FILES,
        })
      }),
  )

  server.registerTool(
    'get_import_job',
    {
      title: 'Get import job',
      description: `Read a model import job: its state, profile, error, the source manifest's SHA-256 once queued, and per file its path, role, bytes, state and latest upload (state, received bytes, expiry). Never returns a capability or a disk path. States: uploading, validating, queued, then the queue's (running, review_ready, publishing, published); cancelled and expired are final, and failed is final unless the queue retries the job. ${QUEUED} Refusals: not_found, ${STORE_REFUSALS}.`,
      inputSchema: z.strictObject({ jobId: JobIdSchema }),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    ({ jobId }) =>
      withStore((store) => {
        const job = store.getImportJob(jobId)
        return job ? result(jobView(job)) : refusal({ ok: false, code: 'not_found' })
      }),
  )

  server.registerTool(
    'cancel_import_job',
    {
      title: 'Cancel import job',
      description: `Cancel a model import job that is still uploading or validating (from \`queued\` on, the job is the import worker's and cannot be cancelled here): its uploads stop, the files it received are deleted and it ends \`cancelled\`. Cancelling a cancelled job changes nothing. When files could not all be removed yet, the job is still cancelled and \`note\` says so; a later cancel and the editor's sweep try again. From \`queued\` on, refused \`not_cancellable\` with the job's \`state\`. Refusals: not_found, ${STORE_REFUSALS}.`,
      inputSchema: z.strictObject({ jobId: JobIdSchema }),
      annotations: { ...DESTRUCTIVE_TOOL_ANNOTATIONS, idempotentHint: true },
    },
    ({ jobId }) =>
      withStore(async (store) => {
        let cancelled: Awaited<ReturnType<ImportUploadStore['cancelImportJob']>>
        try {
          cancelled = await store.cancelImportJob(jobId)
        } catch (error) {
          // The cancel commits before the job's folders are removed: say what is true now.
          if (store.getImportJob(jobId)?.state !== 'cancelled') throw error
          return result({
            job: { id: jobId, state: 'cancelled' },
            note: "Some of the job's files could not be removed yet; a later cancel_import_job and the editor's sweep try again.",
          })
        }
        if (!cancelled.ok) return refusal(cancelled)
        return result({ job: cancelled.job })
      }),
  )

  server.registerTool(
    'reissue_import_upload',
    {
      title: 'Reissue import upload',
      description: `Get a new upload capability for a file of an uploading model import job that has not arrived: its body failed, or its capability was lost or expired. The file's earlier capabilities stop working and any partial bytes are deleted. Returns \`upload\` with the fields create_import_job gives per file. Refusals: upload_in_progress (a body for the file is still arriving), file_present, job_not_uploading (with the job's \`state\`), not_found, ${STORE_REFUSALS}.`,
      inputSchema: z.strictObject(reissueImportUploadInput),
      annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    },
    ({ jobId, fileId }, ctx) =>
      withStore(async (store) => {
        const issued = await store.reissueUpload(jobId, fileId)
        if ('ok' in issued)
          return refusal(issued, 'No import job has that id, or it has no such file.')
        const address = addressFor(ctx)
        return result({
          upload: issuedUpload(address, issued),
          ...addressNote(address),
          next: SEND_FILES,
        })
      }),
  )
}

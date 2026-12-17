import type { AssetInput } from '@pascal-app/core'
import { collisionKey, manifestPathProblem } from '@pascal-app/core/import-contract'
import type { ImportReviewView } from '@pascal-app/mcp/imports/review'
import type {
  ImportJobSummary,
  IssuedUpload,
  ImportJobView as UploadJobView,
} from '@pascal-app/mcp/imports/upload'

/**
 * The browser side of `/api/imports`: declare a job, stream each file to its single-use upload
 * URL, follow, cancel, publish and list. The server is the authority on every rule; the selection
 * check here only spares a round trip.
 */

/** What `GET /api/imports/<job>` answers: the job and its files, and from review on its review. */
export type ImportJobView = UploadJobView & { review: ImportReviewView | null }
export type ImportJobState = ImportJobView['state']
export type { ImportJobSummary, ImportReviewView }
export type ImportProfile = 'preserve-detail' | 'balanced' | 'lightweight-mobile'
export type IssuedUploadWithUrl = IssuedUpload & { url: string }

/** What `GET /api/imports` reports, the same numbers the server enforces. */
export interface ImportLimits {
  maxFileBytes: number
  maxJobBytes: number
  maxFilesPerJob: number
  uploadTokenTtlMs: number
}

/**
 * A request the server (or the network) refused. `code` is the server's error code, or one of
 * `network` (no answer), `cancelled` (stopped from this page) and, for an answer without a code,
 * one derived from its status.
 */
export interface ImportRefusal {
  ok: false
  code: string
  /** The HTTP status; 0 when no answer came. */
  status: number
  detail?: string
  /** A failed publication's own error code, such as `converter_output_invalid`. */
  cause?: string
  retryAfterSeconds?: number
}

export type ImportResult<T> = ({ ok: true } & T) | ImportRefusal

const API = '/api/imports'

/** A code for an answer whose body had none, such as a proxy's own 413 page. */
export function codeForStatus(status: number): string {
  if (status === 401) return 'unauthorized'
  if (status === 408) return 'stalled'
  if (status === 413) return 'too_large'
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'server_error'
  return 'unexpected'
}

function refusal(status: number, body: unknown, retryAfter: string | null): ImportRefusal {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const result: ImportRefusal = {
    ok: false,
    code: typeof record.error === 'string' ? record.error : codeForStatus(status),
    status,
  }
  if (typeof record.detail === 'string') result.detail = record.detail
  if (typeof record.cause === 'string') result.cause = record.cause
  const seconds = retryAfter === null ? Number.NaN : Number(retryAfter)
  if (Number.isFinite(seconds) && seconds >= 0) result.retryAfterSeconds = seconds
  return result
}

const isAbort = (error: unknown) => error instanceof Error && error.name === 'AbortError'

async function call<T extends object>(
  path: string,
  init: RequestInit = {},
): Promise<ImportResult<T>> {
  let response: Response
  try {
    response = await fetch(path, { cache: 'no-store', credentials: 'same-origin', ...init })
  } catch (error) {
    return { ok: false, code: isAbort(error) ? 'cancelled' : 'network', status: 0 }
  }
  let body: unknown = null
  try {
    body = await response.json()
  } catch (error) {
    if (isAbort(error)) return { ok: false, code: 'cancelled', status: 0 }
  }
  if (!response.ok) return refusal(response.status, body, response.headers.get('retry-after'))
  return { ok: true, ...(body as T) }
}

const jsonInit = (method: string, value: unknown, signal?: AbortSignal): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value),
  signal,
})

export const listImports = (signal?: AbortSignal) =>
  call<{ jobs: ImportJobSummary[]; limits: ImportLimits }>(API, { signal })

export const getImportJob = (jobId: string, signal?: AbortSignal) =>
  call<{ job: ImportJobView }>(`${API}/${encodeURIComponent(jobId)}`, { signal })

export const cancelImport = (jobId: string) =>
  call<{ job: { id: string; state: 'cancelled' } }>(`${API}/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
  })

export interface PublishedImport {
  job: { id: string; state: 'published'; itemId: string }
  /** True when the job had been published before: nothing was listed twice. */
  already: boolean
}

const publishing = new Map<string, Promise<ImportResult<PublishedImport>>>()

/**
 * Publishes a reviewed job into the workspace library. One request per job at a time: a call while
 * one is in flight gets that request's answer, so a double click sends one request. The server is
 * idempotent too: a job published before answers its item again with `already: true`.
 */
export function publishImport(jobId: string): Promise<ImportResult<PublishedImport>> {
  const pending = publishing.get(jobId)
  if (pending) return pending
  const request = call<PublishedImport>(`${API}/${encodeURIComponent(jobId)}/publish`, {
    method: 'POST',
  }).finally(() => publishing.delete(jobId))
  publishing.set(jobId, request)
  return request
}

/** A workspace library item by id, as the Workspace items view lists it; null when not listed. */
export async function findWorkspaceItem(
  itemId: string,
): Promise<ImportResult<{ item: AssetInput | null }>> {
  const listed = await call<{ items: AssetInput[] }>('/api/workspace-items')
  if (!listed.ok) return listed
  return { ok: true, item: listed.items.find((item) => item.id === itemId) ?? null }
}

export interface DeclaredFile {
  path: string
  role: 'primary' | 'dependency'
  bytes: number
}

export const declareImport = (profile: ImportProfile, files: DeclaredFile[]) =>
  call<{
    job: { id: string; state: 'uploading'; expiresAt: number }
    uploads: IssuedUploadWithUrl[]
  }>(API, jsonInit('POST', { profile, files }))

/** A new capability for a file whose body failed or whose capability lapsed. */
export const reissueUpload = (jobId: string, fileId: string) =>
  call<{ upload: IssuedUploadWithUrl }>(
    `${API}/${encodeURIComponent(jobId)}/uploads`,
    jsonInit('POST', { fileId }),
  )

export interface UploadOptions {
  /** Bytes sent so far and the file's size; called as the browser reports progress. */
  onProgress?: (sent: number, total: number) => void
  signal?: AbortSignal
  /** Tests pass a fake; the page uses the browser's. */
  createRequest?: () => XMLHttpRequest
}

/**
 * Sends one file with a streaming `PUT` to its capability's URL. `XMLHttpRequest` because fetch
 * reports no upload progress. The capability goes only in `Authorization`, never in the URL.
 */
export function uploadFile(
  upload: IssuedUploadWithUrl,
  body: Blob,
  options: UploadOptions = {},
): Promise<ImportResult<{ job: { id: string; state: ImportJobState } }>> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ ok: false, code: 'cancelled', status: 0 })
      return
    }
    const request = options.createRequest?.() ?? new XMLHttpRequest()
    const stop = () => request.abort()
    const finish = (result: ImportResult<{ job: { id: string; state: ImportJobState } }>) => {
      options.signal?.removeEventListener('abort', stop)
      resolve(result)
    }
    request.open('PUT', upload.url)
    request.setRequestHeader('Authorization', `Bearer ${upload.token}`)
    request.responseType = 'text'
    request.upload.onprogress = (event) =>
      options.onProgress?.(event.loaded, event.lengthComputable ? event.total : body.size)
    request.onload = () => {
      let parsed: unknown = null
      try {
        parsed = JSON.parse(request.responseText)
      } catch {}
      if (request.status >= 200 && request.status < 300) {
        options.onProgress?.(body.size, body.size)
        finish({ ok: true, job: (parsed as { job: { id: string; state: ImportJobState } }).job })
      } else {
        finish(refusal(request.status, parsed, request.getResponseHeader('retry-after')))
      }
    }
    request.onerror = () => finish({ ok: false, code: 'network', status: 0 })
    request.onabort = () => finish({ ok: false, code: 'cancelled', status: 0 })
    options.signal?.addEventListener('abort', stop, { once: true })
    request.send(body)
  })
}

/**
 * Refusals a new capability cannot fix: the file no longer matches its declaration, or the job
 * stopped taking files. Anything else (an expired or used capability, a dropped or idle
 * connection, a full server) may succeed on a reissue.
 */
const FINAL_UPLOAD_CODES = new Set([
  'too_large',
  'length_mismatch',
  'sha256_mismatch',
  'job_not_uploading',
  'not_found',
  'file_present',
  'cancelled',
])

export const canRetryUpload = (refusal: ImportRefusal) => !FINAL_UPLOAD_CODES.has(refusal.code)

/** The job routes take a cancel from these states only; from `queued` on it is the queue's. */
export const CANCELLABLE_STATES: ReadonlySet<ImportJobState> = new Set(['uploading', 'validating'])

// ---------------------------------------------------------------- selection

/** A picked file's manifest path: its name in NFC, since some systems hand out decomposed names. */
export const manifestPathOf = (file: { name: string }) => file.name.normalize('NFC')

export type SelectionProblem =
  | { code: 'too_many_files'; count: number; max: number }
  | { code: 'job_too_large'; bytes: number; max: number }
  | { code: 'file_too_large'; name: string; bytes: number; max: number }
  | { code: 'invalid_name'; name: string }
  | { code: 'duplicate_name'; name: string }

/** The server's own declaration rules, checked before declaring as a courtesy. */
export function selectionProblems(
  files: readonly { name: string; size: number }[],
  limits: ImportLimits,
): SelectionProblem[] {
  const problems: SelectionProblem[] = []
  if (files.length > limits.maxFilesPerJob)
    problems.push({ code: 'too_many_files', count: files.length, max: limits.maxFilesPerJob })
  const total = files.reduce((sum, file) => sum + file.size, 0)
  // One file over both limits is reported once, as a file too large.
  if (total > limits.maxJobBytes && !(files.length === 1 && total > limits.maxFileBytes))
    problems.push({ code: 'job_too_large', bytes: total, max: limits.maxJobBytes })
  const seen = new Set<string>()
  for (const file of files) {
    const path = manifestPathOf(file)
    if (file.size > limits.maxFileBytes)
      problems.push({
        code: 'file_too_large',
        name: file.name,
        bytes: file.size,
        max: limits.maxFileBytes,
      })
    if (manifestPathProblem(path)) problems.push({ code: 'invalid_name', name: file.name })
    const key = collisionKey(path)
    if (seen.has(key)) problems.push({ code: 'duplicate_name', name: file.name })
    seen.add(key)
  }
  return problems
}

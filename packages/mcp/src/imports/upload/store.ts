/**
 * Roadmap phase 2: streaming upload into managed staging. A job is declared first (its files,
 * sizes and optional SHA-256s), which issues one single-use capability per file; each file then
 * arrives as one streamed body, is counted and hashed while it is written, and is moved into
 * `source/` only once it matches its declaration. When the last file is in place the job is handed
 * to the queue (`uploading → validating → queued`) with its source manifest's hash.
 *
 * Ownership and rules: docs/spatial-studio/IMPORT-PIPELINE-CONTRACT.md. This module moves jobs out
 * of `uploading` and `validating` only.
 *
 * Every state change is a guarded update, so several processes on one database stay consistent.
 * Bodies are meant to arrive at one process (the editor): a partial file sits at one path per file,
 * so two live receivers of one file in different processes could disturb each other's bytes. The
 * handoff reads every source file back and checks its SHA-256, so wrong bytes fail the job rather
 * than reach the queue.
 */
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync } from 'node:fs'
import { chmod, mkdir, open, rename, rm, rmdir, stat, statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomId } from '@pascal-app/core'
import {
  collisionKey,
  createManifest,
  type ManifestEntry,
  manifestPathProblem,
  ProfileIdSchema,
  Sha256Schema,
  type SourceManifest,
} from '@pascal-app/core/import-contract'
import { z } from 'zod'
import type { SqliteDatabase } from '../../storage/sqlite-driver'
import { resolveDefaultDatabasePath } from '../../storage/sqlite-scene-store'
import {
  IMPORT_ID,
  IMPORT_LIMITS,
  importsRoot,
  type JobState,
  jobDir,
  manifestRoleOf,
  openImportDatabase,
  sourcePath,
  stagingPath,
  transitionJob,
  type UploadSessionState,
} from '../contract'
import { hashUploadToken, newUploadToken, uploadTokenMatches } from './tokens'

const MiB = 1024 * 1024

/** Free space that must remain on the volume after a body of the file's full size is written. */
export const DEFAULT_DISK_RESERVE_BYTES = 64 * MiB
/** A body that sends nothing for this long is abandoned. */
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000
/** At most this often a receiver records its progress, which also keeps its job from expiring. */
const PROGRESS_INTERVAL_MS = 1_000
/** How often `recover()` runs while the store is open. */
export const DEFAULT_SWEEP_INTERVAL_MS = 60_000
/** Bodies one process receives at once; more wait their turn (429). */
export const DEFAULT_MAX_ACTIVE_UPLOADS = 4
/** Jobs still taking files at once; a new one waits until one finishes or lapses (429). */
export const DEFAULT_MAX_UPLOADING_JOBS = 20
/**
 * How long validation may take before the job counts as abandoned (`expires_at` while
 * `validating`): a validation that keeps failing on a passing fault is retried until then.
 */
export const VALIDATION_WINDOW_MS = 10 * 60_000
/** A parse bound only: the job limit is `IMPORT_LIMITS.maxFilesPerJob`, reported on its own. */
const MAX_DECLARED_FILES = 1024

export type ImportPrincipal = 'admin' | 'scene-token'
export type DeclaredRole = 'primary' | 'dependency'

export const UPLOAD_ERROR_CODES = [
  'invalid_request',
  'invalid_path',
  'path_collision',
  'primary_count',
  'too_many_files',
  'file_too_large',
  'job_too_large',
  'too_many_jobs',
  'too_many_uploads',
  'not_found',
  'invalid_token',
  'token_expired',
  'upload_in_progress',
  'upload_closed',
  'job_not_uploading',
  'file_present',
  'not_cancellable',
  'too_large',
  'length_mismatch',
  'sha256_mismatch',
  'insufficient_storage',
  'stalled',
  'aborted',
  'write_failed',
] as const
export type UploadErrorCode = (typeof UPLOAD_ERROR_CODES)[number]

export interface UploadFailure {
  ok: false
  code: UploadErrorCode
  /** Bounded and free of tokens and disk paths. */
  detail?: string
}

const failure = (code: UploadErrorCode, detail?: string): UploadFailure =>
  detail === undefined ? { ok: false, code } : { ok: false, code, detail }

const FileDeclarationSchema = z.strictObject({
  path: z.string().max(4096),
  role: z.enum(['primary', 'dependency']),
  bytes: z.number().int().nonnegative(),
  sha256: Sha256Schema.optional(),
})
export type FileDeclaration = z.infer<typeof FileDeclarationSchema>

export const CreateImportJobSchema = z.strictObject({
  profile: ProfileIdSchema,
  files: z.array(FileDeclarationSchema).min(1).max(MAX_DECLARED_FILES),
})
export type CreateImportJobRequest = z.infer<typeof CreateImportJobSchema>

/** One capability: shown once, bound to one file of one job, its exact size and an expiry. */
export interface IssuedUpload {
  uploadId: string
  fileId: string
  path: string
  role: DeclaredRole
  bytes: number
  token: string
  expiresAt: number
}

export interface CreatedImportJob {
  ok: true
  job: { id: string; state: 'uploading'; expiresAt: number }
  uploads: IssuedUpload[]
}

export interface ReceivedUpload {
  ok: true
  /** True when the session had already completed: nothing was read or written this time. */
  replay: boolean
  upload: { uploadId: string; fileId: string; bytes: number; sha256: string }
  job: { id: string; state: JobState }
}

export interface ImportJobView {
  id: string
  state: JobState
  profile: string
  manifestSha256: string | null
  error: { code: string; detail: string | null } | null
  createdAt: number
  updatedAt: number
  expiresAt: number | null
  files: {
    id: string
    path: string
    role: DeclaredRole
    bytes: number
    state: 'staging' | 'present' | 'deleted'
    sha256: string | null
    upload: {
      id: string
      state: UploadSessionState
      receivedBytes: number
      expiresAt: number
    } | null
  }[]
}

/** One row of a caller's recent imports: what a list shows, with no per-file detail. */
export interface ImportJobSummary {
  id: string
  state: JobState
  profile: string
  error: { code: string; detail: string | null } | null
  createdAt: number
  updatedAt: number
  expiresAt: number | null
  /** The declared path of the job's primary file. */
  primaryPath: string
  fileCount: number
  /** Declared bytes of every file. */
  bytes: number
}

/** The most jobs one list answers. */
export const MAX_LISTED_IMPORT_JOBS = 50

/** Where a body's bytes go. Injectable so tests can make the disk fill up. */
export interface UploadSink {
  write(chunk: Uint8Array): Promise<void>
  sync(): Promise<void>
  close(): Promise<void>
}

/** Opens a new file exclusively: an existing file, or a link planted at the path, is refused. */
export async function openFileSink(path: string): Promise<UploadSink> {
  const handle = await open(path, 'wx')
  return {
    async write(chunk) {
      let offset = 0
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset)
        offset += bytesWritten
      }
    },
    sync: () => handle.sync(),
    close: () => handle.close(),
  }
}

export async function volumeFreeBytes(directory: string): Promise<number> {
  const info = await statfs(directory)
  return Number(info.bavail) * Number(info.bsize)
}

export interface ImportUploadStoreOptions {
  /** Exact SQLite database path; resolved like the scene store's when omitted. */
  databasePath?: string
  env?: NodeJS.ProcessEnv
  now?: () => number
  idleTimeoutMs?: number
  diskReserveBytes?: number
  freeBytes?: (directory: string) => Promise<number>
  openSink?: (path: string) => Promise<UploadSink>
  /** How often `recover()` runs while open; 0 runs it only on open. */
  sweepIntervalMs?: number
  maxActiveUploads?: number
  maxUploadingJobs?: number
  /** Where operational messages go: job ids and error codes, never a token or a disk path. */
  log?: (message: string) => void
}

/** Thrown inside a receive to stop it with a known code. */
class UploadAbort extends Error {
  constructor(readonly code: UploadErrorCode) {
    super(code)
  }
}

class HandoffProblem extends Error {
  constructor(
    readonly code: 'manifest_mismatch' | 'internal_error',
    message: string,
  ) {
    super(message)
  }
}

interface SessionRow {
  id: string
  job_id: string
  file_id: string
  token_sha256: string
  state: UploadSessionState
  max_bytes: number
  received_bytes: number
  expires_at: number
  job_state: JobState
  file_sha256: string | null
}

interface FileRow {
  id: string
  role: 'source' | 'dependency'
  manifest_path: string
  bytes: number
  sha256: string | null
  state: 'staging' | 'present' | 'deleted'
}

interface JobRow {
  id: string
  state: JobState
  profile: string
  manifest_sha256: string | null
  error_code: string | null
  error_detail: string | null
  created_at: number
  updated_at: number
  expires_at: number | null
}

const USER_ROLES = `role IN ('source', 'dependency')`
const ignore = () => {}

export class ImportUploadStore {
  /** Receivers running in this process, so a cancel can stop them mid-body. */
  private readonly active = new Map<
    string,
    { jobId: string; fileId: string; controller: AbortController }
  >()
  /** Bytes promised to bodies still arriving, so two receivers cannot spend the same free space. */
  private reservedBytes = 0
  /** Jobs this process is validating now, so a sweep does not start the same work twice. */
  private readonly validating = new Set<string>()
  private sweep: ReturnType<typeof setInterval> | null = null
  private recovering: Promise<void> | null = null
  private readonly now: () => number
  private readonly idleTimeoutMs: number
  private readonly diskReserveBytes: number
  private readonly freeBytes: (directory: string) => Promise<number>
  private readonly openSink: (path: string) => Promise<UploadSink>
  private readonly maxActiveUploads: number
  private readonly maxUploadingJobs: number
  private readonly log: (message: string) => void

  private constructor(
    private readonly db: SqliteDatabase,
    readonly root: string,
    options: ImportUploadStoreOptions,
  ) {
    this.now = options.now ?? Date.now
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.diskReserveBytes = options.diskReserveBytes ?? DEFAULT_DISK_RESERVE_BYTES
    this.freeBytes = options.freeBytes ?? volumeFreeBytes
    this.openSink = options.openSink ?? openFileSink
    this.maxActiveUploads = options.maxActiveUploads ?? DEFAULT_MAX_ACTIVE_UPLOADS
    this.maxUploadingJobs = options.maxUploadingJobs ?? DEFAULT_MAX_UPLOADING_JOBS
    this.log = options.log ?? ((message) => console.warn(`import upload: ${message}`))
  }

  /**
   * Opens the existing database (WAL, busy timeout) and finishes what a crash left; then
   * `recover()` runs again every `sweepIntervalMs`, so a handoff the database refused, or a
   * receiver that went silent, is dealt with without a restart.
   */
  static async open(options: ImportUploadStoreOptions = {}): Promise<ImportUploadStore> {
    const databasePath = options.databasePath ?? resolveDefaultDatabasePath(options.env)
    const db = await openImportDatabase(databasePath)
    try {
      const root = importsRoot(databasePath)
      mkdirSync(root, { recursive: true })
      const store = new ImportUploadStore(db, root, options)
      await store.recover()
      const interval = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS
      if (interval > 0) {
        store.sweep = setInterval(() => {
          store.recover().catch((error) => store.log(`sweep failed: ${errorName(error)}`))
        }, interval)
        store.sweep.unref?.()
      }
      return store
    } catch (error) {
      db.close()
      throw error
    }
  }

  close(): void {
    if (this.sweep) clearInterval(this.sweep)
    this.sweep = null
    for (const { controller } of this.active.values())
      controller.abort(new UploadAbort('job_not_uploading'))
    this.db.close()
  }

  // ------------------------------------------------------------ create

  async createImportJob(
    input: { principal: ImportPrincipal } & CreateImportJobRequest,
  ): Promise<CreatedImportJob | UploadFailure> {
    const { principal, ...request } = input
    if (principal !== 'admin' && principal !== 'scene-token')
      return failure('invalid_request', 'unknown principal')
    const parsed = CreateImportJobSchema.safeParse(request)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      return failure('invalid_request', issue ? `${issue.path.join('.')}: ${issue.message}` : '')
    }
    const { profile, files } = parsed.data
    const problem = declarationProblem(files)
    if (problem) return problem

    const now = this.now()
    const expiresAt = now + IMPORT_LIMITS.uploadTokenTtlMs
    const jobId = randomId()
    const uploads: IssuedUpload[] = files.map((file) => ({
      uploadId: randomId(),
      fileId: randomId(),
      path: file.path,
      role: file.role,
      bytes: file.bytes,
      token: newUploadToken(),
      expiresAt,
    }))
    const busy = this.transaction(() => {
      // Abandoned jobs (past `expires_at`) do not count: the reconciler expires them.
      const open = this.db
        .query(
          `SELECT count(*) AS n FROM import_jobs
           WHERE state = 'uploading' AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .get(now) as { n: number }
      if (open.n >= this.maxUploadingJobs) return true
      this.db
        .query(
          `INSERT INTO import_jobs (id, state, principal, profile, created_at, updated_at, expires_at)
           VALUES (?, 'uploading', ?, ?, ?, ?, ?)`,
        )
        .run(jobId, principal, profile, now, now, expiresAt)
      files.forEach((file, i) => {
        const upload = uploads[i] as IssuedUpload
        this.insertFile(jobId, upload.fileId, file, now)
        this.insertSession(jobId, upload, now)
      })
      return false
    })
    if (busy) return failure('too_many_jobs', `at most ${this.maxUploadingJobs} jobs taking files`)
    return { ok: true, job: { id: jobId, state: 'uploading', expiresAt }, uploads }
  }

  /**
   * A new capability for a file that has not arrived (a failed body, a lost or expired token).
   * Earlier capabilities for the file stop working. Refused while a body for the file is still
   * arriving. The caller decides who may ask: this deployment has one admin, and the admin session
   * and the scene API token are equally trusted, so `principal` is recorded, not enforced.
   */
  async reissueUpload(jobId: string, fileId: string): Promise<IssuedUpload | UploadFailure> {
    if (!IMPORT_ID.test(jobId) || !IMPORT_ID.test(fileId)) return failure('not_found')
    const now = this.now()
    // Every check is made inside the transaction that issues: a body that another process finished,
    // or a receiver that claimed the file, before it began is seen here, so the removal below never
    // takes a file that has just been verified or one being written.
    const issued = this.transaction((): IssuedUpload | UploadFailure => {
      const job = this.db.query(`SELECT state FROM import_jobs WHERE id = ?`).get(jobId) as {
        state: JobState
      } | null
      if (!job) return failure('not_found')
      const file = this.db
        .query(
          `SELECT id, role, manifest_path, bytes, sha256, state FROM import_files
           WHERE id = ? AND job_id = ? AND ${USER_ROLES}`,
        )
        .get(fileId, jobId) as FileRow | null
      if (!file) return failure('not_found')
      if (job.state !== 'uploading') return failure('job_not_uploading', job.state)
      if (file.state !== 'staging') return failure('file_present')
      const live = this.db
        .query(
          `SELECT id FROM import_upload_sessions
           WHERE file_id = ? AND state = 'receiving' AND updated_at >= ?`,
        )
        .all(fileId, now - this.staleAfterMs()) as { id: string }[]
      const inProcess = [...this.active.values()].some((receiver) => receiver.fileId === fileId)
      if (live.length > 0 || inProcess) return failure('upload_in_progress')

      const upload: IssuedUpload = {
        uploadId: randomId(),
        fileId,
        path: file.manifest_path,
        role: manifestRoleOf(file.role),
        bytes: file.bytes,
        token: newUploadToken(),
        expiresAt: now + IMPORT_LIMITS.uploadTokenTtlMs,
      }
      this.db
        .query(
          `UPDATE import_upload_sessions
           SET state = CASE state WHEN 'open' THEN 'cancelled' ELSE 'failed' END, updated_at = ?
           WHERE file_id = ? AND state IN ('open', 'receiving')`,
        )
        .run(now, fileId)
      this.insertSession(jobId, upload, now)
      this.extendJob(jobId, upload.expiresAt)
      return upload
    })
    if ('ok' in issued) return issued
    // Whatever a failed or abandoned body left behind, including a file a crash left in source/
    // before its row said `present`; no live receiver writes here now.
    await rm(stagingPath(this.root, jobId, fileId), { force: true })
    await rm(sourcePath(this.root, jobId, fileId), { force: true })
    return issued
  }

  // ------------------------------------------------------------ receive

  /**
   * Streams one file's body into staging. The token, the session and the job are checked, and a
   * declared length over the limit refused, before a byte is read. The body is counted and hashed
   * as it is written and stops at the file's declared size; any failure once reading has begun
   * deletes the partial file and closes the session for good, so a retry needs a new capability.
   */
  receiveUpload(
    uploadId: string,
    token: string,
    body: ReadableStream<Uint8Array> | null,
    options: { contentLength?: number; signal?: AbortSignal } = {},
  ): Promise<ReceivedUpload | UploadFailure> {
    return this.receive(uploadId, token, body, options, false)
  }

  private async receive(
    uploadId: string,
    token: string,
    body: ReadableStream<Uint8Array> | null,
    options: { contentLength?: number; signal?: AbortSignal },
    retried: boolean,
  ): Promise<ReceivedUpload | UploadFailure> {
    const refuse = (code: UploadErrorCode, detail?: string) => {
      body?.cancel().catch(ignore)
      return failure(code, detail)
    }
    if (!IMPORT_ID.test(uploadId)) return refuse('not_found')
    const session = this.session(uploadId)
    if (!session) return refuse('not_found')
    if (!uploadTokenMatches(token, session.token_sha256)) return refuse('invalid_token')

    if (session.state === 'complete') {
      body?.cancel().catch(ignore)
      return {
        ok: true,
        replay: true,
        upload: {
          uploadId,
          fileId: session.file_id,
          bytes: session.received_bytes,
          sha256: session.file_sha256 ?? '',
        },
        job: { id: session.job_id, state: session.job_state },
      }
    }
    if (session.state === 'receiving') return refuse('upload_in_progress')
    if (session.state !== 'open') return refuse('upload_closed', session.state)
    const now = this.now()
    if (session.expires_at <= now) {
      this.db
        .query(
          `UPDATE import_upload_sessions SET state = 'expired', updated_at = ?
           WHERE id = ? AND state = 'open'`,
        )
        .run(now, uploadId)
      return refuse('token_expired')
    }
    if (session.job_state !== 'uploading') return refuse('job_not_uploading', session.job_state)

    const declared = options.contentLength
    if (declared !== undefined) {
      if (!Number.isSafeInteger(declared) || declared < 0) return refuse('invalid_request')
      if (declared > session.max_bytes) return refuse('too_large')
      if (declared < session.max_bytes) return refuse('length_mismatch')
    }

    let free: number
    try {
      free = await this.freeBytes(this.root)
    } catch {
      return refuse('insufficient_storage', 'free space could not be measured')
    }
    // From here to the claim nothing awaits, so the check and the reservation are one step.
    if (this.active.size >= this.maxActiveUploads) return refuse('too_many_uploads')
    if (free - this.reservedBytes < session.max_bytes + this.diskReserveBytes)
      return refuse('insufficient_storage')
    const claimedAt = this.now()
    let claimed: boolean
    try {
      claimed = this.transaction(() => {
        const changed =
          this.db
            .query(
              `UPDATE import_upload_sessions SET state = 'receiving', updated_at = ?
               WHERE id = ? AND state = 'open' AND expires_at > ?
                 AND EXISTS (SELECT 1 FROM import_jobs j
                             WHERE j.id = import_upload_sessions.job_id AND j.state = 'uploading')`,
            )
            .run(claimedAt, uploadId, claimedAt).changes === 1
        if (changed) this.extendJob(session.job_id, claimedAt + IMPORT_LIMITS.uploadTokenTtlMs)
        return changed
      })
    } catch {
      return refuse('write_failed')
    }
    // Another request moved the session while free space was measured. Nothing has been read,
    // so answer from its new state; a session never returns to `open`, so this happens once.
    if (!claimed) {
      if (retried) return refuse('upload_closed')
      return this.receive(uploadId, token, body, options, true)
    }

    this.reservedBytes += session.max_bytes
    const controller = new AbortController()
    this.active.set(uploadId, { jobId: session.job_id, fileId: session.file_id, controller })
    try {
      const received = await this.stream(session, body, options.signal, controller.signal)
      if (!received.ok) return received
      // The file is stored whatever happens next; a validation the database refused now is
      // finished by the next `recover()`.
      if (received.validate) await this.validate(session.job_id)
      const job = this.db
        .query(`SELECT state FROM import_jobs WHERE id = ?`)
        .get(session.job_id) as {
        state: JobState
      } | null
      return {
        ok: true,
        replay: false,
        upload: {
          uploadId,
          fileId: session.file_id,
          bytes: received.bytes,
          sha256: received.sha256,
        },
        job: { id: session.job_id, state: job?.state ?? 'uploading' },
      }
    } finally {
      this.reservedBytes -= session.max_bytes
      this.active.delete(uploadId)
    }
  }

  private async stream(
    session: SessionRow,
    body: ReadableStream<Uint8Array> | null,
    clientSignal: AbortSignal | undefined,
    cancelSignal: AbortSignal,
  ): Promise<{ ok: true; bytes: number; sha256: string; validate: boolean } | UploadFailure> {
    const { id: uploadId, job_id: jobId, file_id: fileId, max_bytes: limit } = session
    const staging = stagingPath(this.root, jobId, fileId)
    const source = sourcePath(this.root, jobId, fileId)
    const signal = clientSignal ? AbortSignal.any([clientSignal, cancelSignal]) : cancelSignal
    const reader = body?.getReader() ?? null
    const hash = createHash('sha256')
    let received = 0
    let sink: UploadSink | null = null
    let moved = false
    try {
      await mkdir(dirname(staging), { recursive: true })
      await mkdir(dirname(source), { recursive: true })
      throwIfAborted(signal)
      sink = await this.openStaging(staging)
      // A cancel that landed while the folders were made must not leave them behind.
      throwIfAborted(signal)
      let lastProgress = this.now()
      while (reader) {
        const next = await readChunk(reader, this.idleTimeoutMs, signal)
        if (next.done) break
        const chunk = next.value
        if (received + chunk.byteLength > limit) throw new UploadAbort('too_large')
        await sink.write(chunk)
        hash.update(chunk)
        received += chunk.byteLength
        const now = this.now()
        if (now - lastProgress >= PROGRESS_INTERVAL_MS) {
          lastProgress = now
          // Cancelled, or given up as dead, by another process: stop reading.
          if (!this.recordProgress(uploadId, jobId, received, now))
            throw new UploadAbort('upload_closed')
        }
      }
      if (received !== limit) throw new UploadAbort('length_mismatch')
      const sha256 = hash.digest('hex')
      if (session.file_sha256 !== null && session.file_sha256 !== sha256)
        throw new UploadAbort('sha256_mismatch')
      await sink.sync()
      await sink.close()
      sink = null
      await chmod(staging, 0o444)
      await rename(staging, source)
      moved = true
      await syncDirectory(dirname(source))

      const now = this.now()
      const lastFile = this.transaction((): boolean | null => {
        const current = this.session(uploadId)
        if (current?.state !== 'receiving' || current.job_state !== 'uploading') return null
        this.db
          .query(
            `UPDATE import_files SET state = 'present', bytes = ?, sha256 = ?, updated_at = ?
             WHERE id = ? AND state = 'staging'`,
          )
          .run(received, sha256, now, fileId)
        this.db
          .query(
            `UPDATE import_upload_sessions
             SET state = 'complete', received_bytes = ?, updated_at = ?
             WHERE id = ? AND state = 'receiving'`,
          )
          .run(received, now, uploadId)
        const row = this.db
          .query(
            `SELECT count(*) AS n FROM import_files
             WHERE job_id = ? AND ${USER_ROLES} AND state <> 'present'`,
          )
          .get(jobId) as { n: number }
        // The last file: the move to `validating` commits with it, so no job is ever left with
        // every file present and still `uploading`. Exactly one receiver sees n === 0.
        return (
          row.n === 0 &&
          transitionJob(this.db, jobId, 'uploading', 'validating', now, {
            expiresAt: now + VALIDATION_WINDOW_MS,
          })
        )
      })
      // Cancelled (or expired) while the body was arriving: the bytes are not wanted.
      if (lastFile === null) throw new UploadAbort('job_not_uploading')
      return { ok: true, bytes: received, sha256, validate: lastFile }
    } catch (error) {
      // Not awaited: on a Node request body (undici over a Node stream) a cancel waits for the
      // pending read, which a silent client never ends, so awaiting it would hold the session,
      // its reservation and its partial file until Node's own request timeout.
      reader?.cancel().catch(ignore)
      await sink?.close().catch(ignore)
      await rm(staging, { force: true }).catch(ignore)
      if (moved) await rm(source, { force: true }).catch(ignore)
      this.db
        .query(
          `UPDATE import_upload_sessions SET state = 'failed', received_bytes = ?, updated_at = ?
           WHERE id = ? AND state = 'receiving'`,
        )
        .run(received, this.now(), uploadId)
      const job = this.db.query(`SELECT state FROM import_jobs WHERE id = ?`).get(jobId) as {
        state: JobState
      } | null
      if (job?.state !== 'uploading') await removeEmptyFolders(this.root, jobId)
      return failure(failureCode(error))
    }
  }

  /** An exclusive open; a partial file a crashed receiver left at the same path is removed first. */
  private async openStaging(path: string): Promise<UploadSink> {
    try {
      return await this.openSink(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      await rm(path, { force: true })
      return this.openSink(path)
    }
  }

  /** False when the session is no longer this receiver's. */
  private recordProgress(uploadId: string, jobId: string, received: number, now: number): boolean {
    const changed = this.db
      .query(
        `UPDATE import_upload_sessions SET received_bytes = ?, updated_at = ?
         WHERE id = ? AND state = 'receiving'`,
      )
      .run(received, now, uploadId).changes
    if (changed !== 1) return false
    this.extendJob(jobId, now + IMPORT_LIMITS.uploadTokenTtlMs)
    return true
  }

  // ------------------------------------------------------------ handoff

  /**
   * Every file is present and the job is `validating`: check the files on disk again, build the
   * manifest and queue the job. Guarded moves make a repeat harmless.
   */
  private async validate(jobId: string): Promise<void> {
    if (this.validating.has(jobId)) return
    this.validating.add(jobId)
    try {
      await this.validateOnce(jobId)
    } catch (error) {
      // A refused database write: the job stays `validating` and the sweep tries again.
      this.log(`validation of job ${jobId} will be retried: ${errorName(error)}`)
    } finally {
      this.validating.delete(jobId)
    }
  }

  private async validateOnce(jobId: string): Promise<void> {
    let manifest: SourceManifest
    try {
      manifest = await this.buildManifest(jobId)
    } catch (error) {
      // A passing fault (EIO, EMFILE, EAGAIN, EBUSY and the like) is not the files' fault: the
      // job stays `validating`, and the sweep retries until its `expires_at`.
      if (!(error instanceof HandoffProblem) && errnoCode(error) !== null) {
        this.log(`validation of job ${jobId} will be retried: ${errorName(error)}`)
        return
      }
      const problem =
        error instanceof HandoffProblem
          ? error
          : new HandoffProblem('internal_error', 'the source manifest could not be built')
      this.log(`validation of job ${jobId} failed: ${problem.code}`)
      // `expires_at` is left for retention to set; the upload's abandonment time means nothing now.
      transitionJob(this.db, jobId, 'validating', 'failed', this.now(), {
        errorCode: problem.code,
        errorDetail: problem.message,
        expiresAt: null,
      })
      return
    }
    // One guarded move: the queue never sees `queued` without the hash.
    transitionJob(this.db, jobId, 'validating', 'queued', this.now(), {
      manifestSha256: manifest.manifestSha256,
    })
  }

  private async buildManifest(jobId: string): Promise<SourceManifest> {
    const files = this.db
      .query(
        `SELECT id, role, manifest_path, bytes, sha256, state FROM import_files
         WHERE job_id = ? AND ${USER_ROLES}`,
      )
      .all(jobId) as FileRow[]
    if (files.length === 0) throw new HandoffProblem('manifest_mismatch', 'the job has no files')
    const entries: ManifestEntry[] = []
    for (const file of files) {
      if (file.state !== 'present' || file.sha256 === null)
        throw new HandoffProblem('manifest_mismatch', `file ${file.id} is not verified`)
      const path = sourcePath(this.root, jobId, file.id)
      const info = await stat(path).catch(missingAsNull)
      if (!info?.isFile() || info.size !== file.bytes)
        throw new HandoffProblem('manifest_mismatch', `file ${file.id} does not match its record`)
      // Read back what is on disk: the manifest describes these bytes, not the upload's report.
      if ((await hashFile(path).catch(missingAsNull)) !== file.sha256)
        throw new HandoffProblem('manifest_mismatch', `file ${file.id} does not match its record`)
      entries.push({
        path: file.manifest_path,
        role: manifestRoleOf(file.role),
        bytes: file.bytes,
        sha256: file.sha256,
      })
    }
    return createManifest(entries)
  }

  /**
   * Finishes what a crash or a refused write left, on open and then on every sweep:
   * - a receiver that stopped reporting belongs to a process that is gone: its session fails and
   *   its partial file goes;
   * - a job left in `validating` is validated again;
   * - a job this module cancelled has its folders removed if removing them failed before.
   * Every move is guarded, so running this beside live receivers is safe. One run at a time.
   */
  recover(): Promise<void> {
    if (!this.recovering)
      this.recovering = this.recoverOnce().finally(() => {
        this.recovering = null
      })
    return this.recovering
  }

  private async recoverOnce(): Promise<void> {
    const now = this.now()
    const dead = this.db
      .query(
        `SELECT s.id, s.job_id, s.file_id, f.state AS file_state
         FROM import_upload_sessions s JOIN import_files f ON f.id = s.file_id
         WHERE s.state = 'receiving' AND s.updated_at < ?`,
      )
      .all(now - this.staleAfterMs()) as {
      id: string
      job_id: string
      file_id: string
      file_state: FileRow['state']
    }[]
    for (const session of dead) {
      if (this.active.has(session.id)) continue
      const changed = this.db
        .query(
          `UPDATE import_upload_sessions SET state = 'failed', updated_at = ?
           WHERE id = ? AND state = 'receiving'`,
        )
        .run(now, session.id).changes
      if (changed !== 1) continue
      this.log(`upload ${session.id} of job ${session.job_id} stopped reporting and was failed`)
      await rm(stagingPath(this.root, session.job_id, session.file_id), { force: true })
      // A crash between the rename and the commit leaves the bytes in source/ unrecorded.
      if (session.file_state !== 'present')
        await rm(sourcePath(this.root, session.job_id, session.file_id), { force: true })
    }
    // Past `expires_at` a validation is abandoned: the queue's reconciler expires it.
    const validating = this.db
      .query(
        `SELECT id FROM import_jobs
         WHERE state = 'validating' AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .all(now) as { id: string }[]
    for (const { id } of validating) await this.validate(id)
    for (const { id } of this.cancelledHere())
      if (existsSync(jobDir(this.root, id))) await removeUploadFolders(this.root, id)
  }

  /** Cancelled jobs whose files this module deleted, which makes their folders its to remove. */
  private cancelledHere(jobId?: string): { id: string }[] {
    return this.db
      .query(
        `SELECT j.id FROM import_jobs j
         WHERE j.state = 'cancelled' ${jobId ? 'AND j.id = ?' : ''}
           AND EXISTS (SELECT 1 FROM import_files f WHERE f.job_id = j.id AND f.${USER_ROLES})
           AND NOT EXISTS (SELECT 1 FROM import_files f
                           WHERE f.job_id = j.id AND f.${USER_ROLES} AND f.state <> 'deleted')`,
      )
      .all(...(jobId ? [jobId] : [])) as { id: string }[]
  }

  // ------------------------------------------------------------ read and cancel

  /** Bounded metadata: no tokens, no disk paths, no bytes. */
  getImportJob(jobId: string): ImportJobView | null {
    if (!IMPORT_ID.test(jobId)) return null
    const job = this.db
      .query(
        `SELECT id, state, profile, manifest_sha256, error_code, error_detail,
                created_at, updated_at, expires_at
         FROM import_jobs WHERE id = ?`,
      )
      .get(jobId) as JobRow | null
    if (!job) return null
    const files = this.db
      .query(
        `SELECT id, role, manifest_path, bytes, sha256, state FROM import_files
         WHERE job_id = ? AND ${USER_ROLES} ORDER BY manifest_path`,
      )
      .all(jobId) as FileRow[]
    const sessions = this.db
      .query(
        `SELECT id, file_id, state, received_bytes, expires_at FROM import_upload_sessions
         WHERE job_id = ? ORDER BY created_at, rowid`,
      )
      .all(jobId) as {
      id: string
      file_id: string
      state: UploadSessionState
      received_bytes: number
      expires_at: number
    }[]
    const latest = new Map(sessions.map((s) => [s.file_id, s]))
    return {
      id: job.id,
      state: job.state,
      profile: job.profile,
      manifestSha256: job.manifest_sha256,
      error: job.error_code ? { code: job.error_code, detail: job.error_detail } : null,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      expiresAt: job.expires_at,
      files: files.map((file) => {
        const session = latest.get(file.id)
        return {
          id: file.id,
          path: file.manifest_path,
          role: manifestRoleOf(file.role),
          bytes: file.bytes,
          state: file.state,
          sha256: file.state === 'present' ? file.sha256 : null,
          upload: session
            ? {
                id: session.id,
                state: session.state,
                receivedBytes: session.received_bytes,
                expiresAt: session.expires_at,
              }
            : null,
        }
      }),
    }
  }

  /**
   * The jobs one principal declared, newest first, in every state: a session never sees the scene
   * token's jobs or the other way round. Bounded metadata only, like `getImportJob`.
   */
  listImportJobs(principal: ImportPrincipal, limit = 20): ImportJobSummary[] {
    const count = Math.min(Math.max(Math.trunc(limit), 1), MAX_LISTED_IMPORT_JOBS)
    const rows = this.db
      .query(
        `SELECT j.id, j.state, j.profile, j.error_code, j.error_detail,
                j.created_at, j.updated_at, j.expires_at,
                (SELECT f.manifest_path FROM import_files f
                 WHERE f.job_id = j.id AND f.role = 'source') AS primary_path,
                (SELECT count(*) FROM import_files f
                 WHERE f.job_id = j.id AND f.${USER_ROLES}) AS file_count,
                (SELECT coalesce(sum(f.bytes), 0) FROM import_files f
                 WHERE f.job_id = j.id AND f.${USER_ROLES}) AS bytes
         FROM import_jobs j WHERE j.principal = ?
         ORDER BY j.created_at DESC, j.rowid DESC LIMIT ?`,
      )
      .all(principal, count) as (Omit<JobRow, 'manifest_sha256'> & {
      primary_path: string | null
      file_count: number
      bytes: number
    })[]
    return rows.map((job) => ({
      id: job.id,
      state: job.state,
      profile: job.profile,
      error: job.error_code ? { code: job.error_code, detail: job.error_detail } : null,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      expiresAt: job.expires_at,
      primaryPath: job.primary_path ?? '',
      fileCount: job.file_count,
      bytes: job.bytes,
    }))
  }

  /**
   * Cancels a job that has not reached the queue, stops its bodies and deletes its files. Once a
   * job is queued, cancelling it is the queue's move. Cancelling a cancelled job is a no-op.
   */
  async cancelImportJob(
    jobId: string,
  ): Promise<{ ok: true; job: { id: string; state: 'cancelled' } } | UploadFailure> {
    if (!IMPORT_ID.test(jobId)) return failure('not_found')
    for (;;) {
      const job = this.db.query(`SELECT state FROM import_jobs WHERE id = ?`).get(jobId) as {
        state: JobState
      } | null
      if (!job) return failure('not_found')
      if (job.state === 'cancelled') {
        // A repeat also finishes a removal that failed the first time.
        if (this.cancelledHere(jobId).length > 0) await removeUploadFolders(this.root, jobId)
        return { ok: true, job: { id: jobId, state: 'cancelled' } }
      }
      if (job.state !== 'uploading' && job.state !== 'validating')
        return failure('not_cancellable', job.state)
      const from = job.state
      const now = this.now()
      const moved = this.transaction(() => {
        if (!transitionJob(this.db, jobId, from, 'cancelled', now)) return false
        this.db
          .query(
            `UPDATE import_upload_sessions SET state = 'cancelled', updated_at = ?
             WHERE job_id = ? AND state IN ('open', 'receiving')`,
          )
          .run(now, jobId)
        this.db
          .query(
            `UPDATE import_files SET state = 'deleted', updated_at = ?
             WHERE job_id = ? AND ${USER_ROLES} AND state <> 'deleted'`,
          )
          .run(now, jobId)
        return true
      })
      // Another writer moved the job first: answer from where it is now.
      if (!moved) continue
      for (const { jobId: owner, controller } of this.active.values())
        if (owner === jobId) controller.abort(new UploadAbort('job_not_uploading'))
      await removeUploadFolders(this.root, jobId)
      return { ok: true, job: { id: jobId, state: 'cancelled' } }
    }
  }

  // ------------------------------------------------------------ helpers

  private session(uploadId: string): SessionRow | null {
    return (
      (this.db
        .query(
          `SELECT s.id, s.job_id, s.file_id, s.token_sha256, s.state, s.max_bytes,
                  s.received_bytes, s.expires_at, j.state AS job_state, f.sha256 AS file_sha256
           FROM import_upload_sessions s
           JOIN import_jobs j ON j.id = s.job_id
           JOIN import_files f ON f.id = s.file_id
           WHERE s.id = ?`,
        )
        .get(uploadId) as SessionRow | null) ?? null
    )
  }

  private insertFile(jobId: string, fileId: string, file: FileDeclaration, now: number): void {
    this.db
      .query(
        `INSERT INTO import_files
           (id, job_id, role, manifest_path, bytes, sha256, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'staging', ?, ?)`,
      )
      .run(
        fileId,
        jobId,
        file.role === 'primary' ? 'source' : 'dependency',
        file.path,
        file.bytes,
        file.sha256 ?? null,
        now,
        now,
      )
  }

  private insertSession(jobId: string, upload: IssuedUpload, now: number): void {
    this.db
      .query(
        `INSERT INTO import_upload_sessions
           (id, job_id, file_id, token_sha256, state, max_bytes, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
      )
      .run(
        upload.uploadId,
        jobId,
        upload.fileId,
        hashUploadToken(upload.token),
        upload.bytes,
        upload.expiresAt,
        now,
        now,
      )
  }

  /** A job with a capability still valid, or a body still arriving, does not expire. */
  private extendJob(jobId: string, until: number): void {
    this.db
      .query(
        `UPDATE import_jobs SET expires_at = max(coalesce(expires_at, 0), ?)
         WHERE id = ? AND state = 'uploading'`,
      )
      .run(until, jobId)
  }

  /** A live receiver records progress at least once per idle timeout; twice that means gone. */
  private staleAfterMs(): number {
    return 2 * this.idleTimeoutMs + PROGRESS_INTERVAL_MS
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

/** Path rules, one primary, and the byte and count limits, checked before anything is stored. */
function declarationProblem(files: readonly FileDeclaration[]): UploadFailure | null {
  if (files.length > IMPORT_LIMITS.maxFilesPerJob)
    return failure('too_many_files', `at most ${IMPORT_LIMITS.maxFilesPerJob} files`)
  const seen = new Map<string, number>()
  let primaries = 0
  let total = 0
  for (const [i, file] of files.entries()) {
    const problem = manifestPathProblem(file.path)
    if (problem) return failure('invalid_path', `files.${i}: ${problem}`)
    const key = collisionKey(file.path)
    const other = seen.get(key)
    if (other !== undefined)
      return failure('path_collision', `files.${i} collides with files.${other}`)
    seen.set(key, i)
    if (file.role === 'primary') primaries++
    if (file.bytes > IMPORT_LIMITS.maxFileBytes)
      return failure('file_too_large', `files.${i}: at most ${IMPORT_LIMITS.maxFileBytes} bytes`)
    total += file.bytes
  }
  if (primaries !== 1)
    return failure('primary_count', `exactly one primary file, found ${primaries}`)
  if (total > IMPORT_LIMITS.maxJobBytes)
    return failure('job_too_large', `at most ${IMPORT_LIMITS.maxJobBytes} bytes in all`)
  return null
}

/** One read that gives up after `idleMs` without data, or when the client or a cancel aborts. */
function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number,
  signal: AbortSignal,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> {
  const reasonOf = () =>
    signal.reason instanceof UploadAbort ? signal.reason : new UploadAbort('aborted')
  if (signal.aborted) return Promise.reject(reasonOf())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(reasonOf())
    const timer = setTimeout(() => reject(new UploadAbort('stalled')), idleMs)
    signal.addEventListener('abort', onAbort, { once: true })
    reader
      .read()
      .then(resolve, () => reject(new UploadAbort('aborted')))
      .finally(() => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      })
  })
}

function failureCode(error: unknown): UploadErrorCode {
  if (error instanceof UploadAbort) return error.code
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'insufficient_storage'
  return 'write_failed'
}

/** The `code` of a filesystem or database error, or null for anything else. */
function errnoCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : null
}

/** What a log line may say about an error: its code or class, never its message (paths). */
const errorName = (error: unknown) =>
  errnoCode(error) ?? (error instanceof Error ? error.name : 'unknown error')

/** A missing file reads as null; any other error stays an error. */
function missingAsNull(error: unknown): null {
  const code = errnoCode(error)
  if (code === 'ENOENT' || code === 'ENOTDIR') return null
  throw error
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted)
    throw signal.reason instanceof UploadAbort ? signal.reason : new UploadAbort('aborted')
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** This module's folders of a job: `staging/` and `source/`, then the job folder if empty. */
async function removeUploadFolders(root: string, jobId: string): Promise<void> {
  const job = jobDir(root, jobId)
  await rm(`${job}/staging`, { recursive: true, force: true })
  await rm(`${job}/source`, { recursive: true, force: true })
  await rmdir(job).catch(ignore)
}

/** Folders a late receiver made again after its job left `uploading`; only empty ones go. */
async function removeEmptyFolders(root: string, jobId: string): Promise<void> {
  const job = jobDir(root, jobId)
  for (const folder of [`${job}/staging`, `${job}/source`, job]) await rmdir(folder).catch(ignore)
}

/** Makes a rename durable. Some filesystems cannot sync a directory; the rename stands anyway. */
async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r').catch(() => null)
  if (!handle) return
  await handle.sync().catch(ignore)
  await handle.close()
}

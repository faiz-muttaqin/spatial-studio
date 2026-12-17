/**
 * Test support for the queue and worker tests: temporary databases, jobs handed over in `queued`
 * as the upload would leave them (real files, real manifest hash), and an invariant checker.
 * Nothing here is imported by production code.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createManifest } from '@pascal-app/core/import-contract'
import { IMPORT_ID, type JobState, jobDir, sourcePath, stagingPath } from '../../contract'
import { DEFAULT_RECONCILE } from '../housekeeping'
import { lstatOrNull, managedFileStats } from '../safe-fs'
import {
  type ImportAttemptRow,
  type ImportFileRow,
  type ImportJobRow,
  ImportQueue,
  type ImportQueueOptions,
  newImportId,
} from '../store'

export const GIT_SHA = 'a'.repeat(40)
export const PLENTY_OF_DISK = () => Number.MAX_SAFE_INTEGER

export function tempDir(prefix = 'import-queue-'): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return {
    dir,
    cleanup: () => {
      chmodTreeWritable(dir)
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Read-only staged input would stop `rmSync`; make every directory writable first. */
function chmodTreeWritable(dir: string) {
  const stats = lstatOrNull(dir)
  if (!stats?.isDirectory() || stats.isSymbolicLink()) return
  try {
    chmodSync(dir, 0o755)
    for (const name of readdirSync(dir)) chmodTreeWritable(join(dir, name))
  } catch {}
}

export async function openQueue(
  databasePath: string,
  options: Partial<ImportQueueOptions> = {},
): Promise<ImportQueue> {
  return ImportQueue.open({ databasePath, freeBytes: PLENTY_OF_DISK, ...options })
}

export interface FixtureFile {
  path: string
  role?: 'source' | 'dependency'
  content: string
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

/** A job in `queued` with its source files present and verified, as the upload hands it over. */
export async function insertQueuedJob(
  queue: ImportQueue,
  options: {
    files?: FixtureFile[]
    profile?: string
    retention?: ImportJobRow['retention']
    now?: number
  } = {},
): Promise<{ jobId: string; fileIds: string[] }> {
  const now = options.now ?? queue.now()
  const files = options.files ?? [{ path: 'model.blend', role: 'source', content: 'source bytes' }]
  const jobId = newImportId()
  const rows = files.map((f) => ({
    id: newImportId(),
    path: f.path,
    role: f.role ?? 'source',
    bytes: Buffer.byteLength(f.content),
    sha256: sha256(f.content),
    content: f.content,
  }))
  const manifest = await createManifest(
    rows.map((r) => ({
      path: r.path,
      role: r.role === 'source' ? 'primary' : 'dependency',
      bytes: r.bytes,
      sha256: r.sha256,
    })),
  )
  mkdirSync(`${jobDir(queue.root, jobId)}/source`, { recursive: true })
  for (const r of rows)
    writeFileSync(sourcePath(queue.root, jobId, r.id), r.content, { mode: 0o440 })
  queue.db
    .query(
      `INSERT INTO import_jobs (id, state, principal, profile, retention, manifest_sha256,
         created_at, updated_at)
       VALUES (?, 'queued', 'admin', ?, ?, ?, ?, ?)`,
    )
    .run(
      jobId,
      options.profile ?? 'balanced',
      options.retention ?? 'ephemeral',
      manifest.manifestSha256,
      now,
      now,
    )
  const insert = queue.db.query(
    `INSERT INTO import_files (id, job_id, role, manifest_path, bytes, sha256, state, created_at,
       updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'present', ?, ?)`,
  )
  for (const r of rows) insert.run(r.id, jobId, r.role, r.path, r.bytes, r.sha256, now, now)
  return { jobId, fileIds: rows.map((r) => r.id) }
}

/** A job still `uploading`, with partial `.part` files and an open upload session each. */
export function insertUploadingJob(
  queue: ImportQueue,
  options: { expiresAt: number; parts?: string[]; now?: number },
): { jobId: string; fileIds: string[] } {
  const now = options.now ?? queue.now()
  const jobId = newImportId()
  queue.db
    .query(
      `INSERT INTO import_jobs (id, state, principal, profile, created_at, updated_at, expires_at)
       VALUES (?, 'uploading', 'admin', 'balanced', ?, ?, ?)`,
    )
    .run(jobId, now, now, options.expiresAt)
  const fileIds: string[] = []
  mkdirSync(`${jobDir(queue.root, jobId)}/staging`, { recursive: true })
  for (const [i, content] of (options.parts ?? ['partial']).entries()) {
    const id = newImportId()
    fileIds.push(id)
    writeFileSync(stagingPath(queue.root, jobId, id), content)
    queue.db
      .query(
        `INSERT INTO import_files (id, job_id, role, manifest_path, state, created_at, updated_at)
         VALUES (?, ?, 'source', ?, 'staging', ?, ?)`,
      )
      .run(id, jobId, `file-${i}.blend`, now, now)
    queue.db
      .query(
        `INSERT INTO import_upload_sessions (id, job_id, file_id, token_sha256, state, max_bytes,
           expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', 1024, ?, ?, ?)`,
      )
      .run(newImportId(), jobId, id, sha256(id), options.expiresAt, now, now)
  }
  return { jobId, fileIds }
}

/** Forces a job's state for retention fixtures (the publisher does not exist yet). */
export function setJobState(
  queue: ImportQueue,
  jobId: string,
  state: JobState,
  updatedAt?: number,
  expiresAt?: number | null,
) {
  queue.db
    .query(
      `UPDATE import_jobs SET state = ?, updated_at = coalesce(?, updated_at), lease_owner = NULL,
         lease_expires_at = NULL, expires_at = CASE WHEN ? THEN ? ELSE expires_at END WHERE id = ?`,
    )
    .run(state, updatedAt ?? null, expiresAt !== undefined ? 1 : 0, expiresAt ?? null, jobId)
}

export function walkFiles(dir: string): string[] {
  const out: string[] = []
  const stats = lstatOrNull(dir)
  if (!stats) return out
  if (!stats.isDirectory() || stats.isSymbolicLink()) return [dir]
  for (const name of readdirSync(dir).sort()) out.push(...walkFiles(`${dir}/${name}`))
  return out
}

/**
 * Every invariant a reconciled queue must satisfy at `now`, as a list of problems (empty when
 * consistent): no job stuck behind an expired lease, at most one live attempt per job and only
 * the current one, contiguous attempt numbers, every `present` row on disk, nothing on disk that
 * no row or live attempt accounts for, and nothing left of jobs whose retention removes it.
 */
export function consistencyProblems(
  queue: ImportQueue,
  now: number,
  abandonedGraceMs = DEFAULT_RECONCILE.abandonedGraceMs,
): string[] {
  const problems: string[] = []
  const { db, root } = queue
  const jobs = db.query('SELECT * FROM import_jobs').all() as ImportJobRow[]
  const byId = new Map(jobs.map((j) => [j.id, j]))
  for (const job of jobs) {
    const attempts = queue.listAttempts(job.id)
    const label = `job ${job.id} (${job.state})`
    if (job.state === 'running') {
      if (!job.lease_owner || job.lease_expires_at === null)
        problems.push(`${label}: running without a lease`)
      else if (job.lease_expires_at <= now) problems.push(`${label}: stuck behind an expired lease`)
    } else if (job.lease_owner !== null || job.lease_expires_at !== null)
      problems.push(`${label}: holds a lease outside running`)
    attempts.forEach((a, i) => {
      if (a.number !== i + 1) problems.push(`${label}: attempt numbers are not contiguous`)
    })
    if (job.attempt_count !== attempts.length)
      problems.push(`${label}: attempt_count ${job.attempt_count} but ${attempts.length} attempts`)
    const live = attempts.filter((a) => a.state === 'leased' || a.state === 'running')
    if (live.length > 1) problems.push(`${label}: ${live.length} live attempts`)
    if (live.length === 1 && (job.state !== 'running' || live[0]!.number !== job.attempt_count))
      problems.push(`${label}: attempt ${live[0]!.number} is live but not current`)
    if (job.state === 'running' && live.length !== 1)
      problems.push(`${label}: running with no live attempt`)
  }

  const files = db
    .query(`SELECT * FROM import_files WHERE state = 'present'`)
    .all() as ImportFileRow[]
  for (const file of files) {
    const job = byId.get(file.job_id)!
    if (job.state === 'uploading' || job.state === 'validating') continue
    const isSource = file.role === 'source' || file.role === 'dependency'
    if (
      (job.state === 'published' || job.state === 'cancelled' || job.state === 'expired') &&
      (job.retention === 'ephemeral' || (job.retention === 'retain-source' && !isSource))
    )
      problems.push(`file ${file.id}: still present though retention releases it`)
    const path =
      file.role === 'source' || file.role === 'dependency'
        ? sourcePath(root, file.job_id, file.id)
        : `${jobDir(root, file.job_id)}/${file.manifest_path}`
    const stats = managedFileStats(root, path)
    if (!stats || stats.size !== file.bytes)
      problems.push(`file ${file.id}: present but not on disk`)
  }

  for (const name of readdirSync(root)) {
    if (!IMPORT_ID.test(name)) continue
    const job = byId.get(name)
    if (!job) {
      problems.push(`orphan job directory ${name}`)
      continue
    }
    if (job.state === 'uploading' || job.state === 'validating' || job.state === 'publishing')
      continue
    const terminal =
      job.state === 'published' || job.state === 'cancelled' || job.state === 'expired'
    const keepSource = !terminal || job.retention !== 'ephemeral'
    const keepOutputs = !terminal || job.retention === 'retain-all'
    const recorded = new Set(
      (
        db
          .query(`SELECT * FROM import_files WHERE job_id = ? AND state = 'present'`)
          .all(job.id) as ImportFileRow[]
      )
        .filter((f) => (f.role === 'source' || f.role === 'dependency' ? keepSource : keepOutputs))
        .map((f) =>
          f.role === 'source' || f.role === 'dependency'
            ? sourcePath(root, job.id, f.id)
            : `${jobDir(root, job.id)}/${f.manifest_path}`,
        ),
    )
    const attempts = new Map(
      (
        db.query('SELECT * FROM import_attempts WHERE job_id = ?').all(job.id) as ImportAttemptRow[]
      ).map((a) => [a.id, a]),
    )
    for (const path of walkFiles(jobDir(root, job.id))) {
      if (recorded.has(path)) continue
      const rest = path.slice(jobDir(root, job.id).length + 1).split('/')
      if (rest[0] === 'attempts' && rest[1]) {
        const attempt = attempts.get(rest[1])
        const live =
          attempt &&
          (attempt.state === 'leased' ||
            attempt.state === 'running' ||
            (attempt.finished_at === null &&
              (attempt.started_at ?? attempt.created_at) + abandonedGraceMs > now))
        if (live) continue
        problems.push(
          `${path.slice(root.length + 1)}: left by ${attempt ? `${attempt.state} attempt` : 'no attempt'}`,
        )
        continue
      }
      problems.push(`${path.slice(root.length + 1)}: not accounted for`)
    }
    if (terminal && job.retention === 'ephemeral' && lstatOrNull(jobDir(root, job.id)))
      problems.push(`job ${job.id}: directory kept under ephemeral retention`)
  }
  return problems
}

/**
 * A barrier for child processes: returns the directory to pass as `barrier`, and a function that
 * waits until `count` children are ready and then lets them all go at once.
 */
export function makeBarrier(parent: string): {
  dir: string
  release: (count: number) => Promise<void>
} {
  const dir = mkdtempSync(join(parent, 'barrier-'))
  return {
    dir,
    async release(count: number) {
      const deadline = Date.now() + 120_000
      while (readdirSync(dir).filter((n) => n.startsWith('ready-')).length < count) {
        if (Date.now() > deadline) throw new Error('children never became ready')
        await new Promise((r) => setTimeout(r, 10))
      }
      writeFileSync(join(dir, 'go'), '')
    },
  }
}

export interface ChildResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

const CHILD = fileURLToPath(new URL('./child.ts', import.meta.url))

/** Runs `child.ts <command> <args>` in a separate Bun process. */
export function runChild(command: string, args: Record<string, unknown>): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, command, JSON.stringify(args)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => {
      stdout += d
    })
    child.stderr.on('data', (d) => {
      stderr += d
    })
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }))
  })
}

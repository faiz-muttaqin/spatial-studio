import { createHash } from 'node:crypto'
import {
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  CONVERTER_CONTRACT_VERSION,
  type ConversionRequest,
  ConversionRequestSchema,
  CustomProfileSchema,
  createManifest,
  type DeploymentCapabilities,
  type FailureCode,
  type ManifestEntry,
  manifestPathProblem,
  type ProcessLimits,
  ProfileIdSchema,
  type ProfileSelection,
  type SourceManifest,
} from '@pascal-app/core/import-contract'
import { attemptDir, attemptInputPath, manifestRoleOf, sourcePath } from '../contract'
import { insideRealDirectories, managedFileStats } from '../queue/safe-fs'
import type { ImportFileRow, ImportJobRow } from '../queue/store'
import type { AttemptRoots } from './runner'

/** An expected failure while preparing an attempt, carrying its contract failure code. */
export class AttemptFailure extends Error {
  constructor(
    readonly code: FailureCode,
    detail: string,
  ) {
    super(detail)
  }
}

const SUBDIRECTORIES = ['input', 'scratch', 'output', 'logs'] as const

/**
 * Rebuilds the job's `SourceManifest` from its recorded source files and checks it against the
 * hash the upload recorded at handoff. A recorded `source` file is the manifest's `primary`
 * entry; a `dependency` stays a dependency.
 */
export async function verifiedManifest(
  job: ImportJobRow,
  files: readonly ImportFileRow[],
): Promise<SourceManifest> {
  const sources = files.filter((f) => f.role === 'source' || f.role === 'dependency')
  const unusable = sources.filter(
    (f) =>
      f.state !== 'present' || f.manifest_path === null || f.bytes === null || f.sha256 === null,
  )
  if (!sources.length || unusable.length)
    throw new AttemptFailure(
      'manifest_mismatch',
      sources.length
        ? `${unusable.length} source file(s) are not present: ${unusable.map((f) => f.id).join(', ')}`
        : 'the job has no source files',
    )
  const entries: ManifestEntry[] = sources.map((f) => ({
    path: f.manifest_path!,
    role: manifestRoleOf(f.role as 'source' | 'dependency'),
    bytes: f.bytes!,
    sha256: f.sha256!,
  }))
  let manifest: SourceManifest
  try {
    manifest = await createManifest(entries)
  } catch (error) {
    throw new AttemptFailure(
      'manifest_mismatch',
      `the recorded source files do not form a valid manifest: ${(error as Error).message}`,
    )
  }
  if (manifest.manifestSha256 !== job.manifest_sha256)
    throw new AttemptFailure(
      'manifest_mismatch',
      'the recorded source files do not match the manifest hash recorded at upload',
    )
  return manifest
}

/** The job's `profile` column: a named profile, or a custom profile as JSON. */
export function parseProfile(text: string): ProfileSelection | null {
  const named = ProfileIdSchema.safeParse(text)
  if (named.success) return named.data
  try {
    const custom = CustomProfileSchema.safeParse(JSON.parse(text))
    return custom.success ? custom.data : null
  } catch {
    return null
  }
}

export function buildRequest(input: {
  job: ImportJobRow
  attemptId: string
  manifest: SourceManifest
  limits: ProcessLimits
  capabilities: DeploymentCapabilities
  applicationGitSha: string
}): ConversionRequest {
  const profile = parseProfile(input.job.profile)
  if (!profile)
    throw new AttemptFailure(
      'request_invalid',
      `profile ${JSON.stringify(input.job.profile)} is not valid`,
    )
  const parsed = ConversionRequestSchema.safeParse({
    contractVersion: CONVERTER_CONTRACT_VERSION,
    jobId: input.job.id,
    attemptId: input.attemptId,
    manifest: input.manifest,
    route: 'auto',
    profile,
    limits: input.limits,
    capabilities: input.capabilities,
    applicationGitSha: input.applicationGitSha,
  })
  if (!parsed.success)
    throw new AttemptFailure(
      'request_invalid',
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    )
  return parsed.data
}

/**
 * Creates the attempt directory (`input/` empty, `scratch/`, `output/`, `logs/`) and writes
 * `request.json` atomically and read-only. The directory must not exist: each attempt id is
 * claimed once, so an existing one means something else wrote there.
 */
export function prepareAttemptDirectory(
  root: string,
  request: ConversionRequest,
  onStep?: (step: 'prepare:directories' | 'prepare:request-written') => void,
): AttemptRoots {
  const attemptRoot = attemptDir(root, request.jobId, request.attemptId)
  // Housekeeping in another process may remove an empty `attempts/` between the two mkdirs; the
  // attempt's own directory, once it exists, is protected by its live attempt row.
  for (let tries = 1; ; tries++) {
    mkdirSync(dirname(attemptRoot), { recursive: true, mode: 0o750 })
    if (!insideRealDirectories(root, attemptRoot))
      throw new AttemptFailure('internal_error', 'the job directory is reached through a link')
    try {
      mkdirSync(attemptRoot, { mode: 0o750 })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || tries >= 5) throw error
    }
  }
  for (const sub of SUBDIRECTORIES) mkdirSync(`${attemptRoot}/${sub}`, { mode: 0o750 })
  onStep?.('prepare:directories')
  const temporary = `${attemptRoot}/.request.json.partial`
  writeFileSync(temporary, `${JSON.stringify(request)}\n`, { flag: 'wx', mode: 0o440 })
  renameSync(temporary, `${attemptRoot}/request.json`)
  onStep?.('prepare:request-written')
  return { inputRoot: `${attemptRoot}/input`, attemptRoot }
}

/**
 * Copies the verified source files into `input/` at their manifest paths, checking every byte
 * against the manifest, then makes `input/` read-only (files 0440, directories 0550).
 *
 * This is the one place a manifest path reaches the disk: the converter contract (§3) requires
 * `inputRoot` to hold exactly the manifest's files by path, because sources reference each other
 * by relative path. Each path has passed core's `manifestPathProblem`; every directory is created
 * one component at a time and checked not to be a link, and every file is created exclusively
 * without following links. It runs only after the runner's preflight has passed.
 */
export async function stageInput(
  root: string,
  jobId: string,
  attemptId: string,
  manifest: SourceManifest,
  files: readonly ImportFileRow[],
): Promise<void> {
  const inputRoot = `${attemptDir(root, jobId, attemptId)}/input`
  const byPath = new Map(files.map((f) => [f.manifest_path, f]))
  for (const entry of manifest.entries) {
    const file = byPath.get(entry.path)
    const problem = manifestPathProblem(entry.path)
    if (!file || problem)
      throw new AttemptFailure(
        'manifest_mismatch',
        `${entry.path}: ${problem ?? 'no recorded file'}`,
      )
    const source = sourcePath(root, jobId, file.id)
    if (!managedFileStats(root, source))
      throw new AttemptFailure('manifest_mismatch', `source file ${file.id} is missing`)
    // The contract's one way to put a manifest path on disk; it applies core's path rules again.
    const destination = attemptInputPath(root, jobId, attemptId, entry.path)
    const parts = destination.slice(inputRoot.length + 1).split('/')
    let at = inputRoot
    for (const part of parts.slice(0, -1)) {
      at = `${at}/${part}`
      try {
        mkdirSync(at, { mode: 0o750 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const stats = lstatSync(at)
      if (stats.isSymbolicLink() || !stats.isDirectory())
        throw new AttemptFailure(
          'internal_error',
          `input directory ${entry.path} is not a directory`,
        )
    }
    const copied = await copyVerified(source, destination)
    if (copied.bytes !== entry.bytes || copied.sha256 !== entry.sha256)
      throw new AttemptFailure(
        'manifest_mismatch',
        `source file ${file.id} does not match its manifest entry`,
      )
  }
  makeReadOnly(inputRoot)
}

async function copyVerified(from: string, to: string): Promise<{ bytes: number; sha256: string }> {
  const source = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const target = await open(
      to,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o640,
    )
    try {
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(1024 * 1024)
      let bytes = 0
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length, null)
        if (bytesRead === 0) break
        const chunk = buffer.subarray(0, bytesRead)
        hash.update(chunk)
        await target.write(chunk)
        bytes += bytesRead
      }
      return { bytes, sha256: hash.digest('hex') }
    } finally {
      await target.close()
    }
  } finally {
    await source.close()
  }
}

function makeReadOnly(dir: string): void {
  for (const name of readdirSync(dir)) {
    const path = `${dir}/${name}`
    const stats = lstatSync(path)
    if (stats.isDirectory()) makeReadOnly(path)
    else if (stats.isFile()) chmodSync(path, 0o440)
  }
  chmodSync(dir, 0o550)
}

/**
 * The whole content of a regular file of at most `maxBytes`, read once through a descriptor
 * opened without following a final link, so what is hashed is exactly what is parsed. Null when
 * the path is not a regular file inside real directories, or is larger than `maxBytes`.
 */
export async function readBounded(
  root: string,
  path: string,
  maxBytes: number,
): Promise<{ data: Buffer; sha256: string } | null> {
  if (!managedFileStats(root, path)) return null
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    return null
  }
  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size > maxBytes) return null
    const data = Buffer.alloc(stats.size)
    let read = 0
    while (read < data.length) {
      const { bytesRead } = await handle.read(data, read, data.length - read, read)
      if (bytesRead === 0) break
      read += bytesRead
    }
    // A file that grew after the stat is not the file that was measured.
    const { bytesRead: more } = await handle.read(Buffer.alloc(1), 0, 1, read)
    if (read !== data.length || more !== 0) return null
    return { data, sha256: createHash('sha256').update(data).digest('hex') }
  } finally {
    await handle.close()
  }
}

/** SHA-256 and size of a regular file, read without following a final link. */
export async function hashFile(path: string): Promise<{ bytes: number; sha256: string }> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let bytes = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
      bytes += bytesRead
    }
    return { bytes, sha256: hash.digest('hex') }
  } finally {
    await handle.close()
  }
}

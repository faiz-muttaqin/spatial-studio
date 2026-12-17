'use client'

import { formatNumber, type PascalI18n, useLocale, usePascalI18n } from '@pascal-app/core'
import { ArrowLeft, FileUp, LoaderCircle, RefreshCw, RotateCcw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  CANCELLABLE_STATES,
  cancelImport,
  canRetryUpload,
  declareImport,
  getImportJob,
  type ImportJobState,
  type ImportJobSummary,
  type ImportJobView,
  type ImportLimits,
  type ImportProfile,
  type ImportRefusal,
  listImports,
  manifestPathOf,
  type SelectionProblem,
  selectionProblems,
} from '@/lib/import-client'
import { followImportJob } from '@/lib/import-follow'
import { importUploads, type LocalUpload } from '@/lib/import-uploads'

const KiB = 1024
const MiB = 1024 * KiB
const PROFILES: ImportProfile[] = ['preserve-detail', 'balanced', 'lightweight-mobile']

const focus = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
const control = `min-w-0 rounded-lg bg-muted px-2.5 py-2 text-xs ${focus}`
const action = `flex items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground disabled:opacity-50 ${focus}`
const quiet = `flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 ${focus}`

function formatBytes(i18n: PascalI18n, locale: string, bytes: number): string {
  if (bytes >= MiB)
    return i18n._({
      id: 'app.imports.sizeMiB',
      message: '{size} MiB',
      values: { size: formatNumber(bytes / MiB, { max: 1, locale }) },
    })
  return i18n._({
    id: 'app.imports.sizeKiB',
    message: '{size} KiB',
    values: { size: formatNumber(Math.max(bytes / KiB, bytes ? 0.1 : 0), { max: 1, locale }) },
  })
}

function profileLabel(i18n: PascalI18n, profile: string): string {
  if (profile === 'preserve-detail')
    return i18n._({ id: 'app.imports.profileDetail', message: 'Keep detail' })
  if (profile === 'lightweight-mobile')
    return i18n._({ id: 'app.imports.profileMobile', message: 'Light for phones' })
  return i18n._({ id: 'app.imports.profileBalanced', message: 'Balanced' })
}

const notConverted = (job: { state: ImportJobState; error: { code: string } | null }) =>
  job.state === 'failed' && job.error?.code === 'isolation_unavailable'

function stateLabel(
  i18n: PascalI18n,
  job: { state: ImportJobState; error: { code: string } | null },
): string {
  if (notConverted(job))
    return i18n._({ id: 'app.imports.state.notConverted', message: 'Not converted' })
  switch (job.state) {
    case 'uploading':
      return i18n._({ id: 'app.imports.state.uploading', message: 'Uploading' })
    case 'validating':
      return i18n._({ id: 'app.imports.state.validating', message: 'Checking files' })
    case 'queued':
      return i18n._({ id: 'app.imports.state.queued', message: 'Waiting to convert' })
    case 'running':
      return i18n._({ id: 'app.imports.state.running', message: 'Converting' })
    case 'review_ready':
      return i18n._({ id: 'app.imports.state.reviewReady', message: 'Ready for review' })
    case 'publishing':
      return i18n._({ id: 'app.imports.state.publishing', message: 'Adding to the library' })
    case 'published':
      return i18n._({ id: 'app.imports.state.published', message: 'In the library' })
    case 'cancelled':
      return i18n._({ id: 'app.imports.state.cancelled', message: 'Cancelled' })
    case 'expired':
      return i18n._({ id: 'app.imports.state.expired', message: 'Expired' })
    default:
      return i18n._({ id: 'app.imports.state.failed', message: 'Failed' })
  }
}

/** A sentence under the state, for the states that need one. */
function stateNote(i18n: PascalI18n, job: ImportJobView): string | null {
  if (notConverted(job))
    return i18n._({
      id: 'app.imports.note.notConverted',
      message:
        'Conversion is not yet available on this server. Your files arrived and passed their checks; nothing went wrong on your side.',
    })
  if (job.state === 'review_ready')
    return i18n._({
      id: 'app.imports.note.reviewReady',
      message:
        'The converted model is ready. Publishing it to the library is not available here yet.',
    })
  if (job.state === 'expired')
    return i18n._({
      id: 'app.imports.note.expired',
      message: 'The files did not all arrive in time. Start a new import to try again.',
    })
  if (job.state === 'queued')
    return i18n._({
      id: 'app.imports.note.queued',
      message: 'Your files arrived and passed their checks.',
    })
  if (job.state !== 'failed' || !job.error) return null
  if (job.error.code === 'manifest_mismatch')
    return i18n._({
      id: 'app.imports.note.mismatch',
      message: 'The files on the server did not match what was sent. Start a new import.',
    })
  if (job.error.code === 'unsupported_format')
    return i18n._({
      id: 'app.imports.note.unsupported',
      message: 'This file format cannot be converted.',
    })
  return i18n._({
    id: 'app.imports.note.failed',
    message: 'The import failed ({code}).',
    values: { code: job.error.code },
  })
}

/** Every refusal in plain words, with its code where it helps a report. */
function refusalText(i18n: PascalI18n, refusal: ImportRefusal): string {
  switch (refusal.code) {
    case 'unauthorized':
      return i18n._({
        id: 'app.imports.refusal.unauthorized',
        message: 'You are not signed in, or your session ended. Sign in again, then retry.',
      })
    case 'invalid_token':
    case 'token_expired':
    case 'upload_closed':
      return i18n._({
        id: 'app.imports.refusal.expired',
        message: 'The upload link expired or was already used. Try again to get a new one.',
      })
    case 'stalled':
      return i18n._({
        id: 'app.imports.refusal.stalled',
        message: 'The upload stopped because no data arrived for too long (408). Try again.',
      })
    case 'too_large':
      return i18n._({
        id: 'app.imports.refusal.tooLarge',
        message: 'The server refused the file as too large (413).',
      })
    case 'file_too_large':
    case 'job_too_large':
      return i18n._({
        id: 'app.imports.refusal.declaredTooLarge',
        message: 'The files are over the server limit (413). Choose smaller files.',
      })
    case 'too_many_files':
      return i18n._({
        id: 'app.imports.refusal.tooManyFiles',
        message: 'Too many files for one import. Choose fewer files.',
      })
    case 'too_many_jobs':
    case 'too_many_uploads':
    case 'rate_limited':
      return i18n._({
        id: 'app.imports.refusal.busy',
        message:
          'The server is busy (429). Try again in {seconds, plural, one {# second} other {# seconds}}.',
        values: { seconds: refusal.retryAfterSeconds ?? 60 },
      })
    case 'upload_in_progress':
      return i18n._({
        id: 'app.imports.refusal.inProgress',
        message: 'This file is still being received. Wait a moment, then try again.',
      })
    case 'length_mismatch':
    case 'sha256_mismatch':
      return i18n._({
        id: 'app.imports.refusal.changed',
        message: 'The file changed after you chose it. Start a new import.',
      })
    case 'insufficient_storage':
      return i18n._({
        id: 'app.imports.refusal.storage',
        message: 'The server is short of disk space (507). Try again later.',
      })
    case 'job_not_uploading':
      return i18n._({
        id: 'app.imports.refusal.closed',
        message: 'This import no longer takes files.',
      })
    case 'not_found':
      return i18n._({
        id: 'app.imports.refusal.notFound',
        message: 'This import no longer exists.',
      })
    case 'not_cancellable':
      return i18n._({
        id: 'app.imports.refusal.notCancellable',
        message: 'This import can no longer be cancelled.',
      })
    case 'network':
      return i18n._({
        id: 'app.imports.refusal.network',
        message: 'The connection failed. Check your network, then try again.',
      })
    case 'aborted':
      return i18n._({
        id: 'app.imports.refusal.interrupted',
        message: 'The upload was interrupted. Try again.',
      })
    case 'cancelled':
      return i18n._({ id: 'app.imports.refusal.stopped', message: 'Stopped.' })
    default:
      return i18n._({
        id: 'app.imports.refusal.other',
        message: 'The server refused the request ({code}, {status}).',
        values: { code: refusal.code, status: refusal.status },
      })
  }
}

function problemText(i18n: PascalI18n, locale: string, problem: SelectionProblem): string {
  switch (problem.code) {
    case 'too_many_files':
      return i18n._({
        id: 'app.imports.problem.tooManyFiles',
        message: 'You chose {count} files; one import takes at most {max}.',
        values: { count: problem.count, max: problem.max },
      })
    case 'job_too_large':
      return i18n._({
        id: 'app.imports.problem.jobTooLarge',
        message: 'The files add up to {size}; one import takes at most {max}.',
        values: {
          size: formatBytes(i18n, locale, problem.bytes),
          max: formatBytes(i18n, locale, problem.max),
        },
      })
    case 'file_too_large':
      return i18n._({
        id: 'app.imports.problem.fileTooLarge',
        message: '{name} is {size}; each file may be at most {max}.',
        values: {
          name: problem.name,
          size: formatBytes(i18n, locale, problem.bytes),
          max: formatBytes(i18n, locale, problem.max),
        },
      })
    case 'invalid_name':
      return i18n._({
        id: 'app.imports.problem.invalidName',
        message: '{name} has a name the server cannot store. Rename it first.',
        values: { name: problem.name },
      })
    default:
      return i18n._({
        id: 'app.imports.problem.duplicateName',
        message: '{name} has the same name as another file you chose.',
        values: { name: problem.name },
      })
  }
}

function useImportUploads() {
  return useSyncExternalStore(
    importUploads.subscribe,
    importUploads.getSnapshot,
    importUploads.getSnapshot,
  )
}

/**
 * The model import screen: pick files and start a job, watch each file upload, follow the job and
 * cancel it while it still takes files, and see recent imports. Publishing a converted model is
 * not offered yet; `review_ready` is shown as a state only.
 */
export function ModelImportsPanel() {
  const i18n = usePascalI18n()
  const locale = useLocale()
  const uploads = useImportUploads()
  const [limits, setLimits] = useState<ImportLimits | null>(null)
  const [jobs, setJobs] = useState<ImportJobSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [listRefusal, setListRefusal] = useState<ImportRefusal | null>(null)
  const [picked, setPicked] = useState<File[]>([])
  const [primary, setPrimary] = useState(0)
  const [profile, setProfile] = useState<ImportProfile>('balanced')
  const [declaring, setDeclaring] = useState(false)
  const [declareRefusal, setDeclareRefusal] = useState<ImportRefusal | null>(null)
  const [openJobId, setOpenJobId] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)

  const refresh = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    const listed = await listImports(signal)
    if (signal?.aborted) return
    setLoading(false)
    if (!listed.ok) {
      if (listed.code !== 'cancelled') setListRefusal(listed)
      return
    }
    setListRefusal(null)
    setLimits(listed.limits)
    setJobs(listed.jobs)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [refresh])

  const problems = useMemo(
    () => (limits ? selectionProblems(picked, limits) : []),
    [picked, limits],
  )

  async function start() {
    if (!limits || !picked.length || problems.length) return
    setDeclaring(true)
    setDeclareRefusal(null)
    const files = picked.map((file, index) => ({
      path: manifestPathOf(file),
      role: index === primary ? ('primary' as const) : ('dependency' as const),
      bytes: file.size,
    }))
    const declared = await declareImport(profile, files)
    setDeclaring(false)
    if (!declared.ok) {
      setDeclareRefusal(declared)
      return
    }
    const byPath = new Map(files.map((file, index) => [file.path, picked[index] as File]))
    setPicked([])
    setPrimary(0)
    setOpenJobId(declared.job.id)
    await importUploads.start(
      declared.job.id,
      declared.uploads.map((upload) => ({ upload, file: byPath.get(upload.path) as File })),
    )
  }

  if (openJobId)
    return (
      <ImportJobDetail
        jobId={openJobId}
        local={uploads.get(openJobId)}
        onBack={() => {
          setOpenJobId(null)
          void refresh()
        }}
      />
    )

  const conversionUnavailable = jobs.some(notConverted)
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 text-xs">
      <section className="space-y-2" aria-labelledby="model-import-new">
        <h3 id="model-import-new" className="font-medium">
          {i18n._({ id: 'app.imports.newTitle', message: 'Import CAD or 3D files' })}
        </h3>
        <p className="text-muted-foreground">
          {limits
            ? i18n._({
                id: 'app.imports.intro',
                message:
                  'Upload a model and the files it needs, such as textures. Up to {count} files and {size} per import.',
                values: {
                  count: limits.maxFilesPerJob,
                  size: formatBytes(i18n, locale, limits.maxJobBytes),
                },
              })
            : i18n._({
                id: 'app.imports.introPlain',
                message: 'Upload a model and the files it needs, such as textures.',
              })}
        </p>
        {conversionUnavailable && (
          <p className="rounded-lg bg-muted p-2 text-muted-foreground">
            {i18n._({
              id: 'app.imports.unavailable',
              message:
                'Conversion is not yet available on this server: uploads are received and checked, but not converted.',
            })}
          </p>
        )}
        <input
          ref={input}
          type="file"
          multiple
          className="hidden"
          tabIndex={-1}
          onChange={(event) => {
            const files = [...(event.target.files ?? [])]
            event.target.value = ''
            if (!files.length) return
            setPicked(files)
            setPrimary(0)
            setDeclareRefusal(null)
          }}
        />
        <button
          type="button"
          className={`${action} w-full`}
          disabled={declaring}
          onClick={() => input.current?.click()}
        >
          <FileUp className="size-4" aria-hidden />
          {picked.length
            ? i18n._({ id: 'app.imports.chooseAgain', message: 'Choose other files' })
            : i18n._({ id: 'app.imports.choose', message: 'Choose files' })}
        </button>
        {picked.length > 0 && (
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault()
              void start()
            }}
          >
            <fieldset className="space-y-1">
              <legend className="mb-1 text-muted-foreground">
                {i18n._({ id: 'app.imports.mainFile', message: 'Main model file' })}
              </legend>
              {picked.map((file, index) => (
                <label
                  key={index}
                  className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-muted"
                >
                  <input
                    type="radio"
                    name="model-import-primary"
                    className={focus}
                    checked={primary === index}
                    onChange={() => setPrimary(index)}
                  />
                  <span className="min-w-0 flex-1 truncate">{file.name}</span>
                  <span className="text-muted-foreground tabular-nums">
                    {formatBytes(i18n, locale, file.size)}
                  </span>
                </label>
              ))}
            </fieldset>
            <label className="flex items-center justify-between gap-2">
              {i18n._({ id: 'app.imports.profile', message: 'Conversion profile' })}
              <select
                className={control}
                value={profile}
                onChange={(event) => setProfile(event.target.value as ImportProfile)}
              >
                {PROFILES.map((id) => (
                  <option key={id} value={id}>
                    {profileLabel(i18n, id)}
                  </option>
                ))}
              </select>
            </label>
            {problems.length > 0 && (
              <ul role="alert" className="list-disc space-y-1 pl-4 text-destructive">
                {problems.map((problem, index) => (
                  <li key={index}>{problemText(i18n, locale, problem)}</li>
                ))}
              </ul>
            )}
            {declareRefusal && (
              <p role="alert" className="text-destructive">
                {refusalText(i18n, declareRefusal)}
              </p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                className={control}
                disabled={declaring}
                onClick={() => {
                  setPicked([])
                  setDeclareRefusal(null)
                }}
              >
                {i18n._({ id: 'app.imports.clear', message: 'Clear' })}
              </button>
              <button
                type="submit"
                className={`${action} flex-1`}
                disabled={declaring || !limits || problems.length > 0}
              >
                {declaring && <LoaderCircle className="size-4 animate-spin" aria-hidden />}
                {i18n._({ id: 'app.imports.start', message: 'Start import' })}
              </button>
            </div>
          </form>
        )}
      </section>

      <section className="space-y-1" aria-labelledby="model-import-recent">
        <div className="flex items-center justify-between">
          <h3 id="model-import-recent" className="font-medium">
            {i18n._({ id: 'app.imports.recent', message: 'Recent imports' })}
          </h3>
          <button
            type="button"
            className={quiet}
            disabled={loading}
            aria-label={i18n._({ id: 'app.imports.refresh', message: 'Refresh imports' })}
            onClick={() => void refresh()}
          >
            <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} aria-hidden />
          </button>
        </div>
        {listRefusal && (
          <p role="alert" className="text-destructive">
            {refusalText(i18n, listRefusal)}
          </p>
        )}
        {!loading && !listRefusal && !jobs.length && (
          <p className="text-muted-foreground">
            {i18n._({ id: 'app.imports.none', message: 'No imports yet.' })}
          </p>
        )}
        <ul className="divide-y divide-border">
          {jobs.map((job) => (
            <li key={job.id}>
              <button
                type="button"
                className={`flex w-full min-w-0 flex-col items-start gap-0.5 rounded-lg p-1.5 text-left hover:bg-muted ${focus}`}
                onClick={() => setOpenJobId(job.id)}
              >
                <span className="w-full truncate font-medium">{job.primaryPath}</span>
                <span className="text-[11px] text-muted-foreground">
                  {i18n._({
                    id: 'app.imports.recentLine',
                    message: '{state} · {when}',
                    values: {
                      state: stateLabel(i18n, job),
                      when: new Intl.DateTimeFormat([locale, 'en'], {
                        dateStyle: 'medium',
                        timeStyle: 'short',
                      }).format(job.createdAt),
                    },
                  })}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}

function ImportJobDetail({
  jobId,
  local,
  onBack,
}: {
  jobId: string
  local: readonly LocalUpload[] | undefined
  onBack: () => void
}) {
  const i18n = usePascalI18n()
  const locale = useLocale()
  const [job, setJob] = useState<ImportJobView | null>(null)
  const [readRefusal, setReadRefusal] = useState<ImportRefusal | null>(null)
  const [actionRefusal, setActionRefusal] = useState<ImportRefusal | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const refreshButton = useRef<HTMLButtonElement>(null)
  // Read again at once when this page's last file lands, rather than at the next poll.
  const allSent = !!local?.length && local.every((file) => file.status === 'received')
  const [generation, setGeneration] = useState(0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: `allSent` and `generation` restart the follow on purpose
  useEffect(
    () =>
      followImportJob({
        load: (signal) => getImportJob(jobId, signal),
        onJob: (view) => {
          setJob(view)
          setReadRefusal(null)
        },
        onRefusal: setReadRefusal,
        document,
      }),
    [jobId, allSent, generation],
  )

  async function cancel() {
    setCancelling(true)
    setActionRefusal(null)
    importUploads.abort(jobId)
    const result = await cancelImport(jobId)
    setCancelling(false)
    if (!result.ok) setActionRefusal(result)
    // The cancel button goes away with the state; keep keyboard focus in the panel.
    else refreshButton.current?.focus()
    setGeneration((n) => n + 1)
  }

  const files =
    job?.files.map((file) => ({
      id: file.id,
      path: file.path,
      bytes: file.bytes,
      server: file,
      local: local?.find((entry) => entry.fileId === file.id),
    })) ??
    local?.map((entry) => ({
      id: entry.fileId,
      path: entry.path,
      bytes: entry.bytes,
      server: null,
      local: entry,
    })) ??
    []
  const state = job?.state ?? 'uploading'
  const note = job ? stateNote(i18n, job) : null
  const primaryPath = job?.files.find((file) => file.role === 'primary')?.path ?? files[0]?.path

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 text-xs">
      <button type="button" className={`${quiet} self-start`} onClick={onBack}>
        <ArrowLeft className="size-4" aria-hidden />
        {i18n._({ id: 'app.imports.back', message: 'All imports' })}
      </button>
      <div className="space-y-1">
        <h3 className="truncate font-medium">{primaryPath}</h3>
        <p aria-live="polite" className="flex h-5 items-center gap-1.5">
          {job ? (
            <span className="rounded-md bg-muted px-1.5 py-0.5 font-medium">
              {stateLabel(i18n, job)}
            </span>
          ) : (
            <span className="text-muted-foreground">
              {i18n._({ id: 'app.imports.loading', message: 'Reading the import…' })}
            </span>
          )}
          {job && <span className="text-muted-foreground">{profileLabel(i18n, job.profile)}</span>}
        </p>
        {note && <p className="text-muted-foreground">{note}</p>}
        {(readRefusal ?? actionRefusal) && (
          <p role="alert" className="text-destructive">
            {refusalText(i18n, (actionRefusal ?? readRefusal) as ImportRefusal)}
          </p>
        )}
      </div>
      <ul className="space-y-2">
        {files.map((file) => (
          <ImportFileRow
            key={file.id}
            jobId={jobId}
            jobState={state}
            path={file.path}
            bytes={file.bytes}
            server={file.server}
            local={file.local}
          />
        ))}
      </ul>
      <div className="flex h-8 items-center gap-2">
        {CANCELLABLE_STATES.has(state) && (
          <button
            type="button"
            className={`${control} flex items-center gap-1.5`}
            disabled={cancelling}
            onClick={() => void cancel()}
          >
            <X className="size-4" aria-hidden />
            {i18n._({ id: 'app.imports.cancel', message: 'Cancel import' })}
          </button>
        )}
        <button
          ref={refreshButton}
          type="button"
          className={`${quiet} ml-auto`}
          aria-label={i18n._({ id: 'app.imports.refreshJob', message: 'Refresh this import' })}
          onClick={() => setGeneration((n) => n + 1)}
        >
          <RefreshCw className="size-4" aria-hidden />
        </button>
      </div>
    </div>
  )
}

function ImportFileRow({
  jobId,
  jobState,
  path,
  bytes,
  server,
  local,
}: {
  jobId: string
  jobState: ImportJobState
  path: string
  bytes: number
  server: ImportJobView['files'][number] | null
  local: LocalUpload | undefined
}) {
  const i18n = usePascalI18n()
  const locale = useLocale()
  const size = (n: number) => formatBytes(i18n, locale, n)
  let done = 0
  let status: string
  let failed = false
  if (local?.status === 'received' || server?.state === 'present') {
    done = bytes
    status = i18n._({ id: 'app.imports.file.received', message: 'Received' })
  } else if (server?.state === 'deleted') {
    status = i18n._({ id: 'app.imports.file.removed', message: 'Removed' })
  } else if (local?.status === 'failed' && local.refusal) {
    failed = true
    status = refusalText(i18n, local.refusal)
  } else if (local?.status === 'sending') {
    done = local.sent
    status = i18n._({
      id: 'app.imports.file.sending',
      message: 'Sending {sent} of {total}',
      values: { sent: size(local.sent), total: size(bytes) },
    })
  } else if (local?.status === 'waiting') {
    status = i18n._({ id: 'app.imports.file.waiting', message: 'Waiting to send' })
  } else if (server?.upload?.state === 'receiving') {
    done = server.upload.receivedBytes
    status = i18n._({
      id: 'app.imports.file.receiving',
      message: 'Receiving {sent} of {total}',
      values: { sent: size(done), total: size(bytes) },
    })
  } else if (jobState === 'uploading') {
    status = i18n._({ id: 'app.imports.file.notSent', message: 'Not received yet' })
  } else {
    status = i18n._({ id: 'app.imports.file.notReceived', message: 'Not received' })
  }
  const retry =
    failed && local?.refusal && jobState === 'uploading' && canRetryUpload(local.refusal)
  const fraction = bytes > 0 ? Math.min(done / bytes, 1) : done >= bytes ? 1 : 0
  return (
    <li className="space-y-1">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate">{path}</span>
        <span className="text-muted-foreground tabular-nums">{size(bytes)}</span>
      </div>
      <div
        role="progressbar"
        aria-label={path}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(fraction * 100)}
        aria-valuetext={status}
        className="h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={`h-full origin-left rounded-full transition-transform ${failed ? 'bg-destructive' : 'bg-primary'}`}
          style={{ transform: `scaleX(${fraction})` }}
        />
      </div>
      <div className="flex min-h-5 items-start gap-2">
        <span
          className={`min-w-0 flex-1 text-[11px] tabular-nums ${failed ? 'text-destructive' : 'text-muted-foreground'}`}
        >
          {status}
        </span>
        {retry && (
          <button
            type="button"
            className={`${quiet} shrink-0 py-0`}
            onClick={() => void importUploads.retry(jobId, local.fileId)}
          >
            <RotateCcw className="size-3.5" aria-hidden />
            {i18n._({ id: 'app.imports.file.retry', message: 'Try again' })}
          </button>
        )}
      </div>
    </li>
  )
}

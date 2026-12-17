import type { ImportQueueOptions, ReconcileReport } from '@pascal-app/mcp/imports/queue'
import type { ImportWorkerOptions, SlotRunnerOptions } from '@pascal-app/mcp/imports/worker'

/**
 * The model import worker in the editor's Node server: one `ImportWorker` loop over the shared
 * SQLite database, with one conversion slot. It reconciles at start and on its own timers
 * (abandoned uploads expire, retention runs, orphans are removed) and claims queued jobs. They
 * convert through the worker slot only when `PASCAL_IMPORT_CONVERSION=enabled` and the slot's two
 * directories are configured; otherwise they end `failed` with `isolation_unavailable`.
 */

/** `PASCAL_IMPORT_WORKER=off` keeps the loop from starting. Unset, empty or `on` starts it. */
export const IMPORT_WORKER_SETTING = 'PASCAL_IMPORT_WORKER'
/** How long a SIGTERM or SIGINT waits for the loop's current step before the exit goes ahead. */
export const DEFAULT_STOP_TIMEOUT_MS = 3000
/** The first wait before opening again after a failed start (a locked database, say). */
export const DEFAULT_RETRY_MS = 60_000
/** Each further failure doubles the wait, up to this, so a lasting fault logs once an hour. */
export const DEFAULT_MAX_RETRY_MS = 60 * 60_000

/** The wait before the next try: `first`, then doubled each time, never over `max`. */
export const nextRetryMs = (previous: number | null, first: number, max: number) =>
  previous === null ? first : Math.min(previous * 2, max)

const formatDelay = (ms: number) =>
  ms < 1000
    ? `${ms} ms`
    : ms < 60_000
      ? `${Math.round(ms / 1000)} s`
      : `${Math.round(ms / 60_000)} min`

/** A started loop. `stop` lets its current step finish, stops claiming and closes the database. */
export interface RunningImportWorker {
  stop(): Promise<void>
  /** What the loop does with a queued job, for the start log line (no path, no name). */
  readonly conversion?: string
}

const CONVERSION_DISABLED = 'conversion is disabled, so a queued job ends failed'

export type ImportWorkerLog = (message: string) => void

export type LaunchImportWorker = (
  env: NodeJS.ProcessEnv,
  log: ImportWorkerLog,
) => Promise<RunningImportWorker>

type Signal = 'SIGTERM' | 'SIGINT'
const SIGNALS: readonly Signal[] = ['SIGTERM', 'SIGINT']

/** The parts of `process` the hook touches, so a test can send signals to a fake. */
export interface HostProcess {
  readonly pid: number
  on(event: Signal, listener: (signal: Signal) => void): unknown
  removeListener(event: Signal, listener: (signal: Signal) => void): unknown
  listenerCount(event: Signal): number
  kill(pid: number, signal: Signal): unknown
  exit(code?: number | string | null): never
}

export interface ImportWorkerHandle {
  /** Settles (never rejects) once the first start has succeeded or failed. */
  readonly ready: Promise<void>
  /** Stops the loop, at most `stopTimeoutMs` later, and cancels a pending retry. Idempotent. */
  stop(): Promise<void>
}

export interface StartImportWorkerOptions {
  env?: NodeJS.ProcessEnv
  launch?: LaunchImportWorker
  log?: ImportWorkerLog
  host?: HostProcess
  /** Where the one handle per process is kept: `globalThis` unless a test passes its own. */
  holder?: object
  stopTimeoutMs?: number
  retryMs?: number
  maxRetryMs?: number
}

const HANDLE = Symbol.for('spatial-studio.import-worker')
type Holder = { [HANDLE]?: ImportWorkerHandle | null }

const defaultLog: ImportWorkerLog = (message) => console.warn(`import worker: ${message}`)

export function importWorkerSetting(env: NodeJS.ProcessEnv): 'on' | 'off' | 'invalid' {
  const value = env[IMPORT_WORKER_SETTING]
  if (value === undefined || value === '' || value === 'on') return 'on'
  return value === 'off' ? 'off' : 'invalid'
}

/**
 * Starts the loop once per process and stops it on SIGTERM or SIGINT. Next may load the hook
 * again in one process (dev reloads), so the handle lives on `globalThis`. Returns null when the
 * setting is off, during `next build`, or when the setting is not understood (then it stays off).
 * Never throws: a failed start is logged and tried again, `retryMs` later, then at doubling
 * intervals up to `maxRetryMs`.
 */
export function startImportWorker(
  options: StartImportWorkerOptions = {},
): ImportWorkerHandle | null {
  const holder = (options.holder ?? globalThis) as Holder
  if (HANDLE in holder) return holder[HANDLE] ?? null
  const env = options.env ?? process.env
  const log = options.log ?? defaultLog
  if (env.NEXT_PHASE === 'phase-production-build') return null

  const setting = importWorkerSetting(env)
  if (setting !== 'on') {
    log(
      setting === 'off'
        ? `off (${IMPORT_WORKER_SETTING}=off)`
        : `off: ${IMPORT_WORKER_SETTING} must be unset, "on" or "off"`,
    )
    holder[HANDLE] = null
    return null
  }

  const handle = createHandle(env, log, options)
  holder[HANDLE] = handle
  const host = options.host ?? (process as unknown as HostProcess)
  const onSignal = (signal: Signal) => {
    for (const s of SIGNALS) host.removeListener(s, onSignal)
    const stopped = handle.stop()
    // Next's own handler closes its HTTP server, then calls `process.exit`, which can come
    // before the loop's current step ends; that exit waits for the stop. With no other handler,
    // the signal is raised again once stopped, so its default action still ends the process.
    if (host.listenerCount(signal) > 0) holdExit(host, stopped)
    else void stopped.then(() => host.kill(host.pid, signal))
  }
  for (const signal of SIGNALS) host.on(signal, onSignal)
  return handle
}

function createHandle(
  env: NodeJS.ProcessEnv,
  log: ImportWorkerLog,
  options: StartImportWorkerOptions,
): ImportWorkerHandle {
  const launch = options.launch ?? launchImportWorker
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS
  const maxRetryMs = options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS
  let delay: number | null = null
  let running: RunningImportWorker | null = null
  let opening: Promise<void> = Promise.resolve()
  let retry: ReturnType<typeof setTimeout> | null = null
  let stopping: Promise<void> | null = null

  const open = (): Promise<void> => {
    opening = launch(env, log).then(
      async (worker) => {
        if (stopping) return worker.stop()
        running = worker
        log(`started (one slot; ${worker.conversion ?? CONVERSION_DISABLED})`)
      },
      (error) => {
        if (stopping) return
        delay = nextRetryMs(delay, retryMs, maxRetryMs)
        log(`not started (${errorCode(error)}); trying again in ${formatDelay(delay)}`)
        retry = setTimeout(() => {
          retry = null
          void open()
        }, delay)
        retry.unref?.()
      },
    )
    return opening
  }

  const stopNow = async () => {
    if (retry) clearTimeout(retry)
    retry = null
    await opening
    await running?.stop()
  }

  const ready = open()
  return {
    ready,
    stop() {
      stopping ??= (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), stopTimeoutMs)
        })
        const outcome = await Promise.race([
          stopNow().then(
            () => 'stopped' as const,
            (error) => `stop failed (${errorCode(error)})`,
          ),
          timeout,
        ])
        clearTimeout(timer)
        log(
          outcome === 'timeout'
            ? `still busy after ${stopTimeoutMs} ms; exiting anyway (the next start reconciles)`
            : outcome,
        )
      })()
      return stopping
    },
  }
}

function holdExit(host: HostProcess, until: Promise<void>) {
  const exit = host.exit
  host.exit = ((code?: number | string | null) => {
    host.exit = exit
    void until.then(() => exit.call(host, code))
    return undefined as never
  }) as HostProcess['exit']
}

/** What a test may change about the real loop: its clock and timers, and the slot runner's waits. */
export interface ImportWorkerOverrides {
  queue?: Partial<Omit<ImportQueueOptions, 'databasePath'>>
  worker?: Partial<Omit<ImportWorkerOptions, 'queue' | 'runner' | 'applicationGitSha'>>
  slot?: Omit<SlotRunnerOptions, 'slot' | 'requiredChecks'>
}

/** Git's all-zero id: the request's provenance when the deployment did not name its commit. */
const NO_COMMIT = '0'.repeat(40)

/**
 * Opens the queue on the scene database (`resolveDefaultDatabasePath`) with one slot and starts
 * the loop with the runner the settings select: the worker slot's when `PASCAL_IMPORT_CONVERSION`
 * is `enabled` and `PASCAL_IMPORT_SLOT_IN` and `PASCAL_IMPORT_SLOT_OUT` name its directories,
 * otherwise one that refuses. A value the settings do not accept makes the start fail.
 */
export async function launchImportWorker(
  env: NodeJS.ProcessEnv,
  log: ImportWorkerLog,
  overrides: ImportWorkerOverrides = {},
): Promise<RunningImportWorker> {
  const [{ ImportQueue }, worker, { resolveDefaultDatabasePath }] = await Promise.all([
    import('@pascal-app/mcp/imports/queue'),
    import('@pascal-app/mcp/imports/worker'),
    import('@pascal-app/mcp/storage'),
  ])
  let setting: ReturnType<typeof worker.conversionSetting>
  let slot: ReturnType<typeof worker.conversionSlot>
  try {
    setting = worker.conversionSetting(env)
  } catch {
    // Logged by this code: the setting's own message quotes the value.
    throw Object.assign(new Error('conversion setting refused'), {
      code: worker.CONVERSION_SETTING,
    })
  }
  try {
    slot = worker.conversionSlot(env)
  } catch {
    // The paths are not logged.
    throw Object.assign(new Error('slot setting refused'), { code: worker.SLOT_IN_SETTING })
  }
  const runner = worker.selectRunner(setting, slot, overrides.slot)
  const conversion =
    setting !== 'enabled'
      ? CONVERSION_DISABLED
      : slot
        ? 'conversion is enabled, through worker slot 1'
        : 'conversion is enabled but no worker slot is configured, so a queued job ends failed'
  const queue = await ImportQueue.open({
    ...overrides.queue,
    databasePath: resolveDefaultDatabasePath(env),
    maxRunning: 1,
  })
  try {
    const sha = env.PASCAL_RUNTIME_VERSION ?? ''
    const loop = new worker.ImportWorker({
      onReconcile: (report) => {
        const summary = reconcileSummary(report)
        if (summary) log(summary)
      },
      onError: (error) => {
        // The loop also reports a reconcile with errors as one Error; `onReconcile` logged it.
        if ((error as Error)?.message?.startsWith('import reconcile:')) return
        log(`error (${errorCode(error)})`)
      },
      ...overrides.worker,
      queue,
      runner,
      applicationGitSha: /^[0-9a-f]{40}$/.test(sha) ? sha : NO_COMMIT,
    })
    loop.start()
    return {
      conversion,
      async stop() {
        await loop.stop()
        queue.close()
      },
    }
  } catch (error) {
    queue.close()
    throw error
  }
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]*$/

/**
 * An error's code, or the first code down its causes: errno, SQLite's (with the numeric result
 * code `node:sqlite` adds), or `PASCAL_IMPORT_CONVERSION` for a refused setting. `unknown` when
 * there is none. Never message text, which can hold a path or a name.
 */
export function errorCode(error: unknown, depth = 0): string {
  const { code, errcode, cause } = (error ?? {}) as Record<string, unknown>
  if (typeof code === 'string' && ERROR_CODE.test(code))
    return Number.isInteger(errcode) ? `${code} ${errcode}` : code
  return cause !== undefined && depth < 4 ? errorCode(cause, depth + 1) : 'unknown'
}

const PASSES = new Set([
  'leases',
  'stale attempts',
  'queued jobs',
  'publishing',
  'uploads',
  'finished jobs',
  'retention',
  'recorded files',
  'sweep',
])
const ID = /^[0-9a-z]{16,32}$/
const CODE = /^(?:E[A-Z]+|ERR_[A-Z_]+|SQLITE_[A-Z_]+)$/

/**
 * A reconcile error line as `<pass or id> <code>`. The lines name a pass, a row (`job <id>`), or
 * a path below the imports root, whose first part is a job id; later parts can be a file name
 * the uploader chose, so only that first part is kept.
 */
export function errorSummary(line: string): string {
  const at = line.indexOf(': ')
  const where = at < 0 ? line : line.slice(0, at)
  const what = at < 0 ? '' : line.slice(at + 2)
  const id = where.includes('/') ? where.split('/')[0] : where.split(' ').at(-1)
  const subject = PASSES.has(where) ? where : id && ID.test(id) ? id : 'entry'
  return `${subject} ${CODE.test(what) ? what : 'error'}`
}

/** One line for a reconcile that changed or reported something; null when it was quiet. */
export function reconcileSummary(report: ReconcileReport): string | null {
  const counts: [string, number][] = [
    ['leases requeued', report.leasesRequeued.length],
    ['leases failed', report.leasesFailed.length],
    ['stale attempts', report.staleAttempts.length],
    ['queued jobs failed', report.attemptLimitFailed.length + report.queuedTooLong.length],
    ['publishing recovered', report.publishingRecovered.length],
    ['uploads expired', report.uploadsExpired.length],
    ['finished jobs expired', report.finishedExpired.length],
    ['files released', report.filesReleased],
    ['files missing', report.missingFiles.length + report.corruptFiles.length],
    ['files removed', report.removedFiles],
    ['directories removed', report.removedDirs],
    ['bytes reclaimed', report.reclaimedBytes],
    ['unknown entries', report.unknownEntries.length],
  ]
  const parts = counts.filter(([, n]) => n > 0).map(([label, n]) => `${label} ${n}`)
  if (report.errors.length)
    parts.push(
      `errors ${report.errors.length} (${report.errors.slice(0, 5).map(errorSummary).join(', ')})`,
    )
  return parts.length ? `${report.scope} reconcile: ${parts.join(', ')}` : null
}

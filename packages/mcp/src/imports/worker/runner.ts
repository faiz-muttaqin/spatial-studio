import type {
  ConversionRequest,
  IsolationReport,
  ProcessLimits,
} from '@pascal-app/core/import-contract'

/** The two roots an adapter sees (converter contract §3 and §6). */
export interface AttemptRoots {
  /** Read-only: exactly the manifest's files. */
  readonly inputRoot: string
  /** Exclusive to one attempt: `request.json`, `scratch/`, `output/`, `logs/`, `result.json`. */
  readonly attemptRoot: string
}

export interface ConversionExit {
  readonly code: number | null
  readonly signal: string | null
}

/**
 * A converter the runner has started inside its sandbox. The runner must also stop it at the
 * request's `wallTimeMs` by a means that does not depend on the supervisor's process staying
 * alive (the sandbox's own limit, or a slot restart): housekeeping relies on that bound when the
 * supervisor dies with an attempt running.
 */
export interface RunningConversion {
  /** Settles when the converter has exited. */
  readonly exited: Promise<ConversionExit>
  /**
   * Stops the converter's whole process tree: a bounded grace period, then SIGKILL. Resolves only
   * once nothing of the tree is left, so the supervisor can record the attempt ended.
   */
  kill(graceMs: number): Promise<void>
}

/**
 * How a converter is started in a sandbox. The supervisor owns the attempt directory, the
 * request, wall time, cancellation and result collection; a runner owns only the sandbox: it
 * applies the process limits the supervisor passes (memory, CPU, PIDs, open files, bounded
 * scratch, output and logs) and starts the fixed argument vector for the request's route.
 */
export interface ConverterRunner {
  readonly name: string
  /**
   * False for a runner that refuses every attempt at its preflight, before anything is staged:
   * the queue then reserves no disk for its attempts, so a refusal never waits for space.
   */
  readonly converts: boolean
  /** The isolation self-check of contract §9 for these roots. No converter starts unless `ok`. */
  preflight(roots: AttemptRoots, limits: ProcessLimits): Promise<IsolationReport>
  start(
    request: ConversionRequest,
    roots: AttemptRoots,
    limits: ProcessLimits,
  ): Promise<RunningConversion>
}

export const ISOLATION_UNAVAILABLE_DETAIL =
  'conversion is disabled: no worker image has passed the isolation gate with P11 ' +
  '(converter contract §9), so no converter may run'

/**
 * The only runner in this build. Its preflight always fails, so every attempt ends `failed`
 * with `isolation_unavailable` before any user file is staged or any process is started.
 */
export const REFUSING_RUNNER: ConverterRunner = {
  name: 'refusing',
  converts: false,
  async preflight() {
    return {
      ok: false,
      checks: [{ name: 'isolation-gate', passed: false, detail: ISOLATION_UNAVAILABLE_DETAIL }],
    }
  },
  async start() {
    throw new Error(ISOLATION_UNAVAILABLE_DETAIL)
  },
}

/**
 * `PASCAL_IMPORT_CONVERSION`: off unless set, and **not to be enabled**. It exists so that the
 * real runner, once added, sits behind an explicit switch. Until a worker image passes the whole
 * isolation gate with P11 on the deployment runtime, and a reviewed runner is added in its own
 * pull request, `enabled` stops start-up with an error rather than running anything.
 */
export const CONVERSION_SETTING = 'PASCAL_IMPORT_CONVERSION'

export type ConversionSetting = 'disabled' | 'enabled'

/** Reads the setting. Anything but unset or `disabled` stops start-up, `enabled` included. */
export function conversionSetting(env: NodeJS.ProcessEnv = process.env): ConversionSetting {
  const value = env[CONVERSION_SETTING]
  if (value === undefined || value === '' || value === 'disabled') return 'disabled'
  if (value === 'enabled') throw new Error(NO_RUNNER)
  throw new Error(`${CONVERSION_SETTING} must be unset or "disabled", not ${JSON.stringify(value)}`)
}

const NO_RUNNER =
  `${CONVERSION_SETTING}=enabled: this build has no converter runner. Conversion stays ` +
  'disabled until the real worker image passes the isolation gate with P11 ' +
  '(converter contract §9). Unset it.'

export function selectRunner(setting: ConversionSetting): ConverterRunner {
  if (setting === 'enabled') throw new Error(NO_RUNNER)
  return REFUSING_RUNNER
}

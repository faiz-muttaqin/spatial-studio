import { isAbsolute } from 'node:path'
import type {
  ConversionRequest,
  IsolationReport,
  ProcessLimits,
} from '@pascal-app/core/import-contract'
import { createSlotRunner, type SlotDirectories, type SlotRunnerOptions } from './slot-runner'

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
  /** The worker had no matching route and never launched a converter. */
  readonly reason?: 'no-route'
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
  'conversion is disabled: PASCAL_IMPORT_CONVERSION is not enabled, which it may be only once the ' +
  'worker image has passed the isolation gate with P11 (converter contract §9), so no converter may run'

/** A runner whose preflight always fails with `detail`: nothing is staged and nothing starts. */
export function refusingRunner(detail: string): ConverterRunner {
  return {
    name: 'refusing',
    converts: false,
    async preflight() {
      return { ok: false, checks: [{ name: 'isolation-gate', passed: false, detail }] }
    },
    async start() {
      throw new Error(detail)
    },
  }
}

/**
 * The runner while conversion is disabled. Its preflight always fails, so every attempt ends
 * `failed` with `isolation_unavailable` before any user file is staged or any process is started.
 */
export const REFUSING_RUNNER: ConverterRunner = refusingRunner(ISOLATION_UNAVAILABLE_DETAIL)

/**
 * `PASCAL_IMPORT_CONVERSION`: off unless set to `enabled`. Enable it only once the worker image
 * has passed the isolation gate with P11 on the deployment's runtime and its Compose service is
 * applied (DEPLOYMENT.md, "Model import worker image"); conversion then also needs a slot.
 */
export const CONVERSION_SETTING = 'PASCAL_IMPORT_CONVERSION'
/** This process's paths to the worker slot's two volumes: both, or neither. */
export const SLOT_IN_SETTING = 'PASCAL_IMPORT_SLOT_IN'
export const SLOT_OUT_SETTING = 'PASCAL_IMPORT_SLOT_OUT'

export type ConversionSetting = 'disabled' | 'enabled'

/** Reads the setting. Anything but unset, `disabled` or `enabled` stops start-up. */
export function conversionSetting(env: NodeJS.ProcessEnv = process.env): ConversionSetting {
  const value = env[CONVERSION_SETTING]
  if (value === undefined || value === '' || value === 'disabled') return 'disabled'
  if (value === 'enabled') return 'enabled'
  throw new Error(
    `${CONVERSION_SETTING} must be unset, "disabled" or "enabled", not ${JSON.stringify(value)}`,
  )
}

/**
 * The worker slot from `PASCAL_IMPORT_SLOT_IN` and `PASCAL_IMPORT_SLOT_OUT`, or null when neither
 * is set. One without the other, a relative path or the same path twice stops start-up.
 */
export function conversionSlot(env: NodeJS.ProcessEnv = process.env): SlotDirectories | null {
  const inDir = env[SLOT_IN_SETTING] || undefined
  const outDir = env[SLOT_OUT_SETTING] || undefined
  if (!inDir && !outDir) return null
  if (!inDir || !outDir || !isAbsolute(inDir) || !isAbsolute(outDir) || inDir === outDir)
    throw new Error(
      `${SLOT_IN_SETTING} and ${SLOT_OUT_SETTING} must both be set, absolute and distinct`,
    )
  return { name: '1', inDir, outDir }
}

export const NO_SLOT_DETAIL =
  `conversion is enabled but no worker slot is configured (${SLOT_IN_SETTING} and ` +
  `${SLOT_OUT_SETTING}), so no converter may run`

/**
 * The slot runner when conversion is enabled and a slot is configured; otherwise a runner that
 * refuses every attempt before anything is staged. The slot runner requires every isolation
 * check by default; `runnerOptions` is for tests.
 */
export function selectRunner(
  setting: ConversionSetting,
  slot: SlotDirectories | null = null,
  runnerOptions: Omit<SlotRunnerOptions, 'slot'> = {},
): ConverterRunner {
  if (setting !== 'enabled') return REFUSING_RUNNER
  return slot ? createSlotRunner({ ...runnerOptions, slot }) : refusingRunner(NO_SLOT_DETAIL)
}

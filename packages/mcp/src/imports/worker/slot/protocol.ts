/**
 * The slot protocol between the application's slot runner (`../slot-runner.ts`) and the import
 * worker's PID 1 (`./entrypoint.ts`), for the slot-per-worker layout of converter contract §9.1.
 *
 * A slot is two directories that both containers mount:
 * - `in`: written only by the application. The worker mounts it read-only, so neither the worker
 *   nor its converter can change the request, the input, a cancel or the liveness FIFO.
 * - `out`: a size-bounded tmpfs-backed volume the worker writes (scratch, output, logs, result,
 *   heartbeat, status). The application copies results out of it and wipes it between jobs.
 *
 * One worker generation (one container start, one PID namespace) runs at most one job, then its
 * PID 1 exits and the kernel ends every process left in the namespace; the restart policy starts
 * the next generation. Files are the only channel. Liveness is a FIFO the application creates in
 * `in` and the worker's PID 1 holds open for reading for its whole life: opening it for writing
 * without blocking fails with `ENXIO` exactly when no process holds it, which a converter cannot
 * fake (it can only hold it open longer, and it dies with PID 1).
 *
 * This module imports only Node built-ins: the image bundles it with the entrypoint.
 */

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'

export const SLOT_PROTOCOL = 1

/** In the `in` mount. */
export const IN_FILES = {
  epoch: 'epoch.json',
  request: 'request.json',
  input: 'input',
  go: 'go.json',
  cancel: 'cancel.json',
} as const
export const aliveFifoName = (epoch: string) => `alive-${epoch}`

/** In the `out` mount. */
export const OUT_FILES = {
  heartbeat: 'heartbeat.json',
  status: 'status.json',
  result: 'result.json',
  scratch: 'scratch',
  output: 'output',
  logs: 'logs',
  workerLog: 'worker.log',
  stdoutLog: 'converter-stdout.log',
  stderrLog: 'converter-stderr.log',
} as const
export const readyFileName = (epoch: string) => `ready-${epoch}.json`

/** Where the worker container mounts the slot. The runner's paths are its own. */
export const WORKER_MOUNTS = { in: '/slot/in', out: '/slot/out' } as const

/** Control files are small; anything larger is not read. */
export const MAX_CONTROL_FILE_BYTES = 64 * 1024
/** `/proc` and cgroup files the worker reads about itself; anything larger is not read. */
export const MAX_SYSTEM_FILE_BYTES = 1024 * 1024
/** `request.json` holds a manifest of at most 4,096 entries. */
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024
/** The longest grace the worker grants between SIGTERM and SIGKILL. */
export const MAX_GRACE_MS = 30_000
/** The contract's wall-time maximum (§6); the worker never runs a converter longer. */
export const WALL_TIME_CEILING_MS = 300_000
/** Added to the worker's own deadline so the application's timer normally acts first. */
export const DEADLINE_MARGIN_MS = 5000

const HEX32 = /^[0-9a-f]{32}$/
const ATTEMPT_ID = /^[A-Za-z0-9_-]{1,64}$/
export const newEpoch = () => randomBytes(16).toString('hex')

export interface EpochFile {
  readonly protocol: typeof SLOT_PROTOCOL
  readonly epoch: string
}

/** Handing one attempt to one worker generation. */
export interface GoFile {
  readonly protocol: typeof SLOT_PROTOCOL
  readonly epoch: string
  /** The generation that announced the epoch; any other generation refuses this go and exits. */
  readonly bootId: string
  readonly attemptId: string
  /** Epoch milliseconds. A worker that sees the go later starts nothing. */
  readonly startBy: number
  /** Epoch milliseconds. The worker stops its converter by then whatever the application does. */
  readonly deadline: number
  readonly killGraceMs: number
}

export interface CancelFile {
  readonly protocol: typeof SLOT_PROTOCOL
  readonly epoch: string
  readonly attemptId: string
  readonly graceMs: number
}

export interface SelfCheck {
  readonly name: string
  readonly passed: boolean
  readonly detail: string
}

/** Written once by a generation that has announced an epoch, before any converter exists. */
export interface ReadyFile {
  readonly protocol: typeof SLOT_PROTOCOL
  readonly epoch: string
  readonly bootId: string
  readonly startedAt: number
  readonly routes: readonly string[]
  readonly selfCheck: readonly SelfCheck[]
}

export type WorkerPhase = 'idle' | 'running' | 'stopping'

export interface HeartbeatFile {
  readonly protocol: typeof SLOT_PROTOCOL
  readonly epoch: string
  readonly bootId: string
  readonly attemptId: string | null
  readonly phase: WorkerPhase
  readonly at: number
}

/**
 * How a job ended, written by PID 1 after the converter's whole tree is stopped and before PID 1
 * exits. `no-route`: this image has no converter for the input; `refused`: the go or the request
 * was not usable, so nothing started.
 */
export type WorkerOutcome = 'exited' | 'timeout' | 'cancelled' | 'no-route' | 'refused'

export interface StatusFile {
  readonly protocol: typeof SLOT_PROTOCOL
  readonly epoch: string
  readonly bootId: string
  readonly attemptId: string
  readonly outcome: WorkerOutcome
  readonly code: number | null
  readonly signal: string | null
  readonly startedAt: number | null
  readonly endedAt: number
  readonly peakMemoryBytes: number | null
  readonly cpuTimeMs: number | null
  /** Processes the sweep could not end; null where no sweep ran (PID 1 is not the namespace's init). */
  readonly leftAfterSweep: number | null
}

/**
 * The checks a worker reports at boot from inside its own sandbox: the cheap subset of the gate
 * (contract §9.2: P1, P2, P3, P4, P5, P12) and the properties the slot layout relies on. The
 * runner requires every one of them by default.
 */
export const WORKER_SELF_CHECKS = [
  'pid-1',
  'not-dumpable',
  'not-root',
  'no-capabilities',
  'no-new-privileges',
  'seccomp',
  'no-network',
  'read-only-root',
  'slot-mounts-only',
  'out-is-tmpfs',
  'environment',
  'no-runtime-socket',
  'cgroup-limits',
  'rlimit-tool',
  'routes',
] as const

// ---------------------------------------------------------------- validation

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const isMs = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
const isHex32 = (v: unknown): v is string => typeof v === 'string' && HEX32.test(v)

export function parseEpoch(v: unknown): EpochFile | null {
  return isRecord(v) && v.protocol === SLOT_PROTOCOL && isHex32(v.epoch)
    ? { protocol: SLOT_PROTOCOL, epoch: v.epoch }
    : null
}

export function parseGo(v: unknown): GoFile | null {
  if (!isRecord(v) || v.protocol !== SLOT_PROTOCOL) return null
  const { epoch, bootId, attemptId, startBy, deadline, killGraceMs } = v
  if (!isHex32(epoch) || !isHex32(bootId)) return null
  if (typeof attemptId !== 'string' || !ATTEMPT_ID.test(attemptId)) return null
  if (!isMs(startBy) || !isMs(deadline) || !isMs(killGraceMs)) return null
  return { protocol: SLOT_PROTOCOL, epoch, bootId, attemptId, startBy, deadline, killGraceMs }
}

export function parseCancel(v: unknown): CancelFile | null {
  if (!isRecord(v) || v.protocol !== SLOT_PROTOCOL) return null
  const { epoch, attemptId, graceMs } = v
  if (!isHex32(epoch) || typeof attemptId !== 'string' || !ATTEMPT_ID.test(attemptId)) return null
  if (!isMs(graceMs)) return null
  return { protocol: SLOT_PROTOCOL, epoch, attemptId, graceMs }
}

const isCheck = (c: unknown): c is SelfCheck =>
  isRecord(c) &&
  typeof c.name === 'string' &&
  typeof c.passed === 'boolean' &&
  typeof c.detail === 'string'

export function parseReady(v: unknown): ReadyFile | null {
  if (!isRecord(v) || v.protocol !== SLOT_PROTOCOL) return null
  const { epoch, bootId, startedAt, routes, selfCheck } = v
  if (!isHex32(epoch) || !isHex32(bootId) || !isMs(startedAt)) return null
  if (!Array.isArray(routes) || !routes.every((r) => typeof r === 'string')) return null
  if (!Array.isArray(selfCheck) || !selfCheck.every(isCheck)) return null
  return {
    protocol: SLOT_PROTOCOL,
    epoch,
    bootId,
    startedAt,
    routes,
    selfCheck: selfCheck.map((c) => ({ name: c.name, passed: c.passed, detail: c.detail })),
  }
}

export function parseHeartbeat(v: unknown): HeartbeatFile | null {
  if (!isRecord(v) || v.protocol !== SLOT_PROTOCOL) return null
  const { epoch, bootId, attemptId, phase, at } = v
  if (!isHex32(epoch) || !isHex32(bootId) || !isMs(at)) return null
  if (attemptId !== null && (typeof attemptId !== 'string' || !ATTEMPT_ID.test(attemptId)))
    return null
  if (phase !== 'idle' && phase !== 'running' && phase !== 'stopping') return null
  return { protocol: SLOT_PROTOCOL, epoch, bootId, attemptId, phase, at }
}

const OUTCOMES: readonly WorkerOutcome[] = ['exited', 'timeout', 'cancelled', 'no-route', 'refused']
const nullableInt = (v: unknown) => v === null || Number.isSafeInteger(v)

export function parseStatus(v: unknown): StatusFile | null {
  if (!isRecord(v) || v.protocol !== SLOT_PROTOCOL) return null
  const { epoch, bootId, attemptId, outcome, code, signal, startedAt, endedAt } = v
  const { peakMemoryBytes, cpuTimeMs, leftAfterSweep } = v
  if (!isHex32(epoch) || !isHex32(bootId)) return null
  if (typeof attemptId !== 'string' || !ATTEMPT_ID.test(attemptId)) return null
  if (!OUTCOMES.includes(outcome as WorkerOutcome)) return null
  if (!nullableInt(code) || !(signal === null || typeof signal === 'string')) return null
  if (!(startedAt === null || isMs(startedAt)) || !isMs(endedAt)) return null
  if (!nullableInt(peakMemoryBytes) || !nullableInt(cpuTimeMs) || !nullableInt(leftAfterSweep))
    return null
  return {
    protocol: SLOT_PROTOCOL,
    epoch,
    bootId,
    attemptId,
    outcome: outcome as WorkerOutcome,
    code: code as number | null,
    signal: typeof signal === 'string' ? signal.slice(0, 64) : null,
    startedAt: startedAt as number | null,
    endedAt,
    peakMemoryBytes: peakMemoryBytes as number | null,
    cpuTimeMs: cpuTimeMs as number | null,
    leftAfterSweep: leftAfterSweep as number | null,
  }
}

// ---------------------------------------------------------------- files

/**
 * The bytes of a regular file of at most `maxBytes`, or null for anything else: missing, a link,
 * a directory, a FIFO (opened without blocking, so a FIFO planted in `out` cannot stall the
 * reader) or too large. It reads to the end rather than trusting the size `fstat` gives: `/proc`
 * and cgroup files (`memory.events`, `memory.peak`) report 0 bytes and are not empty, and a file
 * still being written can grow. Past `maxBytes`, it stops and returns null.
 */
export function readSmallFile(path: string, maxBytes: number): Buffer | null {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return null
  }
  try {
    if (!fstatSync(fd).isFile()) return null
    const chunks: Buffer[] = []
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1))
    let total = 0
    for (;;) {
      // Sequential reads (no position): some kernel files do not answer positioned ones.
      const n = readSync(fd, buffer, 0, buffer.length, null)
      if (n === 0) return Buffer.concat(chunks, total)
      total += n
      if (total > maxBytes) return null
      chunks.push(Buffer.from(buffer.subarray(0, n)))
    }
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/** A small JSON file through `readSmallFile`, or null. */
export function readJson(path: string, maxBytes = MAX_CONTROL_FILE_BYTES): unknown {
  const data = readSmallFile(path, maxBytes)
  if (!data) return null
  try {
    return JSON.parse(data.toString('utf8'))
  } catch {
    return null
  }
}

/**
 * Writes JSON atomically: a fresh temporary name beside it, then a rename, which replaces a file,
 * link or FIFO at the final name without following it. A directory planted there is removed first,
 * unless `replace` is `file-only`, which gives up instead (for writes repeated while a converter
 * runs, which a converter could otherwise keep busy).
 */
export function writeJsonAtomically(
  path: string,
  value: unknown,
  { replace = 'anything' }: { replace?: 'anything' | 'file-only' } = {},
): void {
  const temporary = `${path}.${randomBytes(6).toString('hex')}.partial`
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o644 })
  try {
    renameSync(temporary, path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (
      replace === 'file-only' ||
      (code !== 'EISDIR' && code !== 'ENOTEMPTY' && code !== 'ENOTDIR')
    ) {
      rmSync(temporary, { force: true })
      throw error
    }
    rmSync(path, { recursive: true, force: true })
    renameSync(temporary, path)
  }
}

/**
 * Whether any process holds the slot's liveness FIFO open for reading. `gone` also when the FIFO
 * does not exist: only the application creates it, in the read-only `in` mount.
 */
export function fifoReaderState(path: string): 'alive' | 'gone' {
  let fd: number
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENXIO' || code === 'ENOENT') return 'gone'
    throw error
  }
  try {
    if (!fstatSync(fd).isFIFO()) throw new Error(`${path} is not a FIFO`)
    return 'alive'
  } finally {
    closeSync(fd)
  }
}

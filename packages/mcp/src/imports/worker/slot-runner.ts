import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  opendirSync,
  renameSync,
  rmdirSync,
  statfsSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type ConversionRequest,
  type IsolationReport,
  manifestPathProblem,
  type ProcessLimits,
} from '@pascal-app/core/import-contract'
import { lstatOrNull } from '../queue/safe-fs'
import { isRecordablePath } from '../queue/store'
import type { AttemptRoots, ConversionExit, ConverterRunner, RunningConversion } from './runner'
import {
  aliveFifoName,
  DEADLINE_MARGIN_MS,
  fifoReaderState,
  type GoFile,
  IN_FILES,
  MAX_GRACE_MS,
  MAX_REQUEST_BYTES,
  newEpoch,
  OUT_FILES,
  parseEpoch,
  parseGo,
  parseHeartbeat,
  parseReady,
  parseStatus,
  type ReadyFile,
  readJson,
  readSmallFile,
  readyFileName,
  type SelfCheck,
  SLOT_PROTOCOL,
  type StatusFile,
  WORKER_SELF_CHECKS,
  writeJsonAtomically,
} from './slot/protocol'
import { LOG_WALK_LIMITS, MAX_RESULT_BYTES } from './supervisor'

/**
 * The application's side of one slot (converter contract §9.1, slot per worker). `inDir` and
 * `outDir` are this process's paths to the volumes the worker container mounts at `/slot/in`
 * (read-only there) and `/slot/out`. See `slot/protocol.ts` for the files that cross them.
 */
export interface SlotDirectories {
  readonly name: string
  readonly inDir: string
  readonly outDir: string
}

export interface SlotRunnerOptions {
  readonly slot: SlotDirectories
  /**
   * Checks that must be reported and pass: names from the worker's self-check
   * (`WORKER_SELF_CHECKS`) and the runner's own (`SLOT_CHECKS`). Default: every one. Tests on a
   * host that is not a worker container pass the subset that host can meet.
   */
  readonly requiredChecks?: readonly string[]
  /** How long a preflight waits for a worker generation to answer. Default 45 s. */
  readonly readyTimeoutMs?: number
  /** Beyond a kill's grace, how long the worker gets to exit before the stop is unconfirmed. */
  readonly confirmMarginMs?: number
  /** A worker that has not taken the go by then starts nothing. Default 15 s. */
  readonly startWindowMs?: number
  /** The grace the worker grants at its own deadline. Default 5 s. */
  readonly killGraceMs?: number
  readonly pollMs?: number
}

/** The runner's own checks, made from this process. */
export const SLOT_CHECKS = ['slot-owner', 'slot-bounded'] as const
/** Room in `out` beyond scratch, output and logs: control files and the heartbeat. */
export const SLOT_OVERHEAD_BYTES = 8 * 1024 * 1024
const TMPFS_MAGIC = 0x01021994
/** Output paths are manifest-like; deeper trees are not copied. */
const OUTPUT_WALK_LIMITS = { maxDepth: 16, maxEntries: 5000, maxFiles: 1000 } as const
const NOTE_FILE = 'slot-runner.log'

class SlotProblem extends Error {
  constructor(
    readonly check: string,
    detail: string,
  ) {
    super(detail)
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const report = (checks: SelfCheck[]): IsolationReport => ({
  ok: checks.length > 0 && checks.every((c) => c.passed),
  checks,
})

/**
 * A converter runner for one worker slot. It stages the attempt's request and input into the
 * slot, hands the job to the worker generation that announced the current epoch, watches the
 * liveness FIFO, copies the result out within the attempt's limits, then wipes the slot and
 * publishes a fresh epoch for the next generation.
 *
 * `selectRunner` returns it only when `PASCAL_IMPORT_CONVERSION=enabled` and the slot's two
 * directories are configured.
 */
export function createSlotRunner(options: SlotRunnerOptions): ConverterRunner {
  const slot = new Slot(options)
  return {
    name: `slot:${options.slot.name}`,
    converts: true,
    preflight: (roots, limits) => slot.preflight(roots, limits),
    start: (request, roots, limits) => slot.start(request, roots, limits),
  }
}

class Slot {
  private readonly name: string
  private readonly inDir: string
  private readonly outDir: string
  private readonly required: readonly string[]
  private readonly readyTimeoutMs: number
  private readonly confirmMarginMs: number
  private readonly startWindowMs: number
  private readonly killGraceMs: number
  private readonly pollMs: number
  /** The idle generation the last passing preflight saw. */
  private ready: ReadyFile | null = null
  /** An attempt of this process is using the slot, from its start until its worker is gone. */
  private busy = false
  private lock: Promise<unknown> = Promise.resolve()

  constructor(options: SlotRunnerOptions) {
    this.name = options.slot.name
    this.inDir = options.slot.inDir
    this.outDir = options.slot.outDir
    this.required = options.requiredChecks ?? [...WORKER_SELF_CHECKS, ...SLOT_CHECKS]
    this.readyTimeoutMs = options.readyTimeoutMs ?? 45_000
    this.confirmMarginMs = options.confirmMarginMs ?? 15_000
    this.startWindowMs = options.startWindowMs ?? 15_000
    this.killGraceMs = Math.min(options.killGraceMs ?? 5000, MAX_GRACE_MS)
    this.pollMs = options.pollMs ?? 100
  }

  private inPath = (name: string) => join(this.inDir, name)
  private outPath = (name: string) => join(this.outDir, name)
  private alive = (epoch: string) => fifoReaderState(this.inPath(aliveFifoName(epoch)))

  /** Preflights and starts never overlap: both read and change the slot's state. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.lock.then(work, work)
    this.lock = run.catch(() => {})
    return run
  }

  preflight(_roots: AttemptRoots, limits: ProcessLimits): Promise<IsolationReport> {
    return this.exclusive(async () => {
      if (this.busy)
        return report([
          {
            name: 'slot-free',
            passed: false,
            detail: `slot ${this.name} is running another attempt`,
          },
        ])
      let ready: ReadyFile
      try {
        ready = await this.prepare()
      } catch (error) {
        return report([
          {
            name: error instanceof SlotProblem ? error.check : 'slot-free',
            passed: false,
            detail: (error as Error).message,
          },
        ])
      }
      this.ready = ready
      const own = this.slotChecks(limits)
      const checks: SelfCheck[] = [
        {
          name: 'worker-ready',
          passed: true,
          detail: `worker ${ready.bootId.slice(0, 8)} is ready in slot ${this.name}`,
        },
      ]
      for (const name of this.required)
        checks.push(
          ready.selfCheck.find((c) => c.name === name) ??
            own.find((c) => c.name === name) ?? {
              name,
              passed: false,
              detail: 'the worker did not report this check',
            },
        )
      return report(checks)
    })
  }

  /**
   * Leaves the slot with an idle worker generation that announced the current epoch, and returns
   * its ready file. A go or a cancel still in `in` means the epoch was handed over (to an attempt
   * of a process that died, one whose stop was not confirmed, or one whose staging failed): it is
   * cancelled, and nothing is wiped until every holder of that epoch's FIFO is gone.
   */
  private async prepare(): Promise<ReadyFile> {
    const budget = Date.now() + this.readyTimeoutMs
    const epoch = parseEpoch(readJson(this.inPath(IN_FILES.epoch)))?.epoch ?? null
    if (lstatOrNull(this.inPath(IN_FILES.go)) || lstatOrNull(this.inPath(IN_FILES.cancel))) {
      const go = parseGo(readJson(this.inPath(IN_FILES.go)))
      if (!lstatOrNull(this.inPath(IN_FILES.cancel)))
        this.writeCancel(
          epoch ?? go?.epoch ?? '0'.repeat(32),
          go?.attemptId ?? 'unknown',
          this.killGraceMs,
        )
      if (epoch && !(await this.waitGone(epoch, budget - Date.now())))
        throw new SlotProblem(
          'slot-free',
          `an earlier attempt${go ? ` (${go.attemptId})` : ''} still holds slot ${this.name}: ` +
            'its worker has not exited after a cancel',
        )
      return this.waitReady(this.reset(epoch), budget - Date.now())
    }
    if (epoch && this.alive(epoch) === 'alive') return this.waitReady(epoch, budget - Date.now())
    return this.waitReady(this.reset(epoch), budget - Date.now())
  }

  private async waitGone(epoch: string, ms: number): Promise<boolean> {
    const until = Date.now() + Math.max(0, ms)
    while (this.alive(epoch) === 'alive') {
      if (Date.now() >= until) return false
      await sleep(this.pollMs)
    }
    return true
  }

  private async waitReady(epoch: string, ms: number): Promise<ReadyFile> {
    const until = Date.now() + Math.max(0, ms)
    for (;;) {
      const ready = parseReady(readJson(this.outPath(readyFileName(epoch))))
      if (ready?.epoch === epoch && this.alive(epoch) === 'alive') return ready
      if (Date.now() >= until)
        throw new SlotProblem(
          'worker-ready',
          `no worker answered in slot ${this.name} within ${ms} ms; is its import worker service running?`,
        )
      await sleep(this.pollMs)
    }
  }

  /**
   * Wipes both directories and publishes a fresh epoch, which a waiting generation then
   * announces. Only ever after the previous epoch's FIFO has no reader: whatever wrote `out` is
   * gone, so nothing can write while it is wiped. The epoch file goes first, so no generation
   * announces the old epoch while the rest is removed.
   */
  private reset(previous: string | null): string {
    if (previous && this.alive(previous) === 'alive')
      throw new SlotProblem('slot-free', `slot ${this.name} still has a live worker`)
    this.ready = null
    const epochFile = this.inPath(IN_FILES.epoch)
    try {
      if (lstatOrNull(epochFile)) unlinkSync(epochFile)
      wipeContents(this.inDir)
      wipeContents(this.outDir)
    } catch (error) {
      throw new SlotProblem(
        'slot-free',
        `slot ${this.name} could not be wiped: ${(error as Error).message}`,
      )
    }
    const epoch = newEpoch()
    execFileSync('mkfifo', ['-m', '600', this.inPath(aliveFifoName(epoch))], { stdio: 'ignore' })
    writeJsonAtomically(epochFile, { protocol: SLOT_PROTOCOL, epoch })
    return epoch
  }

  private writeCancel(epoch: string, attemptId: string, graceMs: number) {
    writeJsonAtomically(this.inPath(IN_FILES.cancel), {
      protocol: SLOT_PROTOCOL,
      epoch,
      attemptId,
      graceMs: Math.min(Math.max(0, Math.round(graceMs)), MAX_GRACE_MS),
    })
  }

  private slotChecks(limits: ProcessLimits): SelfCheck[] {
    const uid = process.getuid?.()
    const owner = (): SelfCheck => {
      const owners = [this.inDir, this.outDir].map((d) => statSync(d).uid)
      return {
        name: 'slot-owner',
        passed: owners.every((o) => o === uid),
        detail: owners.every((o) => o === uid)
          ? 'both slot directories belong to this process, which can always wipe them'
          : `slot directories belong to uid ${owners.join(' and ')}, not ${uid}: they could not be wiped`,
      }
    }
    const bounded = (): SelfCheck => {
      const stats = statfsSync(this.outDir)
      const size = Number(stats.blocks) * Number(stats.bsize)
      const allowed =
        limits.scratchBytes + limits.outputBytes + limits.logBytes + SLOT_OVERHEAD_BYTES
      const tmpfs = Number(stats.type) === TMPFS_MAGIC
      return {
        name: 'slot-bounded',
        passed: tmpfs && size <= allowed,
        detail: !tmpfs
          ? `${this.outDir} is not a tmpfs, so writes to it are not bounded`
          : size > allowed
            ? `${this.outDir} holds ${size} bytes, more than the ${allowed} the limits allow`
            : `${this.outDir} is a tmpfs of ${size} bytes`,
      }
    }
    return (
      [
        ['slot-owner', owner],
        ['slot-bounded', bounded],
      ] as const
    ).map(([name, make]) => {
      try {
        return make()
      } catch (error) {
        return { name, passed: false, detail: `could not check: ${(error as Error).message}` }
      }
    })
  }

  start(
    request: ConversionRequest,
    roots: AttemptRoots,
    limits: ProcessLimits,
  ): Promise<RunningConversion> {
    return this.exclusive(async () => {
      if (this.busy) throw new Error(`slot ${this.name} is running another attempt`)
      const ready = this.ready
      if (!ready)
        throw new Error(`slot ${this.name} has no ready worker: start needs a passing preflight`)
      this.ready = null
      const epoch = parseEpoch(readJson(this.inPath(IN_FILES.epoch)))?.epoch
      if (
        epoch !== ready.epoch ||
        this.alive(epoch) !== 'alive' ||
        lstatOrNull(this.inPath(IN_FILES.go))
      )
        throw new Error(`slot ${this.name} changed after its preflight`)
      this.busy = true
      try {
        await this.stage(request, roots)
      } catch (error) {
        // The idle worker leaves on a cancel; the next preflight wipes the partial input.
        this.writeCancel(ready.epoch, request.attemptId, 0)
        this.busy = false
        throw error
      }
      const now = Date.now()
      const go: GoFile = {
        protocol: SLOT_PROTOCOL,
        epoch: ready.epoch,
        bootId: ready.bootId,
        attemptId: request.attemptId,
        startBy: now + this.startWindowMs,
        deadline: now + limits.wallTimeMs + this.killGraceMs + DEADLINE_MARGIN_MS,
        killGraceMs: this.killGraceMs,
      }
      writeJsonAtomically(this.inPath(IN_FILES.go), go)
      return this.watch(go, roots, limits)
    })
  }

  /**
   * Copies the attempt's `request.json` byte for byte, and every manifest entry from the
   * attempt's verified `input/` into the slot's `input/`, checking each file's size and SHA-256
   * again on the way. Nothing else is staged.
   */
  private async stage(request: ConversionRequest, roots: AttemptRoots): Promise<void> {
    const requestBytes = readSmallFile(join(roots.attemptRoot, 'request.json'), MAX_REQUEST_BYTES)
    if (!requestBytes) throw new Error('the attempt request.json could not be read')
    await writeNew(this.inPath(IN_FILES.request), requestBytes)
    const inputRoot = this.inPath(IN_FILES.input)
    mkdirSync(inputRoot, { mode: 0o755 })
    for (const entry of request.manifest.entries) {
      const problem = manifestPathProblem(entry.path)
      if (problem) throw new Error(`manifest path ${JSON.stringify(entry.path)}: ${problem}`)
      const parts = entry.path.split('/')
      let at = inputRoot
      for (const part of parts.slice(0, -1)) {
        at = join(at, part)
        if (!lstatOrNull(at)) mkdirSync(at, { mode: 0o755 })
        if (!lstatSync(at).isDirectory())
          throw new Error(`${entry.path}: a parent is not a directory`)
      }
      const target = join(inputRoot, ...parts)
      const copied = await copyFile(
        join(roots.inputRoot, ...parts),
        target,
        Number.POSITIVE_INFINITY,
      )
      if (!copied || copied.bytes !== entry.bytes || copied.sha256 !== entry.sha256)
        throw new Error(`${entry.path} does not match its manifest entry`)
      chmodSync(target, 0o444)
    }
  }

  private watch(go: GoFile, roots: AttemptRoots, limits: ProcessLimits): RunningConversion {
    let acked = false
    let cancelled = false
    let stopping = false
    let ended = false
    const gone = (async () => {
      while (this.alive(go.epoch) === 'alive') {
        if (!acked) {
          const beat = parseHeartbeat(readJson(this.outPath(OUT_FILES.heartbeat)))
          if (beat?.bootId === go.bootId && beat.attemptId === go.attemptId) acked = true
          else if (!cancelled && Date.now() > go.startBy + 2000) {
            // The worker never took the go: end the generation so the slot can be reset.
            this.writeCancel(go.epoch, go.attemptId, 0)
            cancelled = true
          }
        }
        await sleep(this.pollMs)
      }
    })()
    const exited = gone.then(async (): Promise<ConversionExit> => {
      const status = parseStatus(readJson(this.outPath(OUT_FILES.status)))
      const mine =
        status?.epoch === go.epoch &&
        status.bootId === go.bootId &&
        status.attemptId === go.attemptId
          ? status
          : null
      let copyFailed = false
      try {
        if (!stopping) await this.copyOut(roots, limits)
      } catch {
        copyFailed = true
      }
      try {
        this.reset(go.epoch)
      } catch {
        // Left for the next preflight, which wipes before it trusts the slot again.
      }
      this.busy = false
      ended = true
      return copyFailed ? { code: null, signal: 'slot-copy-failed' } : exitOf(mine, acked)
    })
    const kill = async (graceMs: number) => {
      if (ended) return
      stopping = true
      if (!cancelled) {
        this.writeCancel(go.epoch, go.attemptId, graceMs)
        cancelled = true
      }
      const bound = Math.min(graceMs, MAX_GRACE_MS) + this.confirmMarginMs
      const done = await Promise.race([exited.then(() => true), sleep(bound).then(() => false)])
      if (!done)
        throw new Error(
          `slot ${this.name}: the worker had not exited ${bound} ms after the cancel; ` +
            'the slot stays reserved until it does',
        )
    }
    return { exited, kill }
  }

  /**
   * Copies what the supervisor reads back into the attempt directory, never more than the
   * attempt's limits: `result.json` (cut to one byte past the 4 MiB the supervisor reads, so it
   * refuses it for its size), regular files under `output/` when they total at most
   * `outputBytes`, and regular files under `logs/` within `logBytes` and the supervisor's walk
   * bounds. Logs past a bound are replaced by one note one byte longer than `logBytes`, so the
   * supervisor records `resource_limit_exceeded`. Outputs past their bound are not copied; the
   * note says why and the supervisor finds them missing. Links and other non-regular files are
   * never copied.
   */
  private async copyOut(roots: AttemptRoots, limits: ProcessLimits): Promise<void> {
    const notes: string[] = []
    await copyFile(
      this.outPath(OUT_FILES.result),
      join(roots.attemptRoot, 'result.json'),
      MAX_RESULT_BYTES + 1,
    )

    const outputs = walkRegular(this.outPath(OUT_FILES.output), 'output', OUTPUT_WALK_LIMITS)
    const outputBytes = 'over' in outputs ? 0 : outputs.reduce((sum, f) => sum + f.size, 0)
    if ('over' in outputs) notes.push(`output/ not copied: ${outputs.over}`)
    else if (outputBytes > limits.outputBytes)
      notes.push(
        `output/ not copied: it holds ${outputBytes} bytes, over the ${limits.outputBytes}-byte limit`,
      )
    else
      for (const file of outputs)
        await copyFile(
          join(this.outDir, file.relative),
          placeUnder(roots.attemptRoot, file.relative),
          file.size,
        )

    const logs = walkRegular(this.outPath(OUT_FILES.logs), 'logs', LOG_WALK_LIMITS)
    const logBytes = 'over' in logs ? 0 : logs.reduce((sum, f) => sum + f.size, 0)
    if ('over' in logs || logBytes > limits.logBytes) {
      const why =
        'over' in logs
          ? logs.over
          : `logs hold ${logBytes} bytes, over the ${limits.logBytes}-byte limit`
      const text = Buffer.from(`${[`logs/ not copied: ${why}`, ...notes].join('\n')}\n`)
      const note = Buffer.alloc(limits.logBytes + 1, '\n')
      text.copy(note, 0, 0, Math.min(text.length, note.length))
      await writeNew(join(roots.attemptRoot, 'logs', NOTE_FILE), note)
      return
    }
    for (const file of logs)
      await copyFile(
        join(this.outDir, file.relative),
        placeUnder(roots.attemptRoot, file.relative),
        file.size,
      )
    const text = Buffer.from(notes.length ? `${notes.join('\n')}\n` : '')
    if (text.length && logBytes + text.length <= limits.logBytes)
      await writeNew(join(roots.attemptRoot, 'logs', NOTE_FILE), text)
  }
}

function exitOf(status: StatusFile | null, acked: boolean): ConversionExit {
  if (!status)
    return { code: null, signal: acked ? 'worker-status-missing' : 'worker-did-not-start' }
  switch (status.outcome) {
    case 'exited':
      return { code: status.code, signal: status.signal }
    case 'no-route':
      return { code: 127, signal: null }
    case 'refused':
      return { code: null, signal: 'worker-refused' }
    case 'timeout':
      return { code: null, signal: 'worker-deadline' }
    case 'cancelled':
      return { code: null, signal: status.signal ?? 'SIGKILL' }
  }
}

/**
 * Removes everything inside `root`, which nothing else writes while this runs (the slot's worker
 * generation has exited). A converter may have left directories of mode 0000, sticky bits, FIFOs
 * or a tree deeper than a path can name: every directory is made the owner's again (this process
 * owns the slot) and every subdirectory is renamed up into `root` before it is emptied, so no path
 * used here is more than two components below `root`. Links are unlinked, never followed.
 */
function wipeContents(root: string): void {
  // Reopen after each bounded batch so deleting or moving entries cannot skip the rest.
  const batch = (path: string): string[] => {
    const directory = opendirSync(path, { bufferSize: 64 })
    try {
      const names: string[] = []
      while (names.length < 64) {
        const entry = directory.readSync()
        if (!entry) break
        names.push(entry.name)
      }
      return names
    } finally {
      directory.closeSync()
    }
  }
  while (true) {
    const names = batch(root)
    if (names.length === 0) break
    for (const name of names) {
      const path = join(root, name)
      const stats = lstatOrNull(path)
      if (!stats) continue
      if (!stats.isDirectory()) {
        unlinkSync(path)
        continue
      }
      chmodSync(path, 0o700)
      while (true) {
        const children = batch(path)
        if (children.length === 0) break
        for (const childName of children) {
          const child = join(path, childName)
          const childStats = lstatOrNull(child)
          if (!childStats) continue
          if (childStats.isDirectory()) {
            // Moving a directory to another parent rewrites its `..`, which needs write permission.
            chmodSync(child, 0o700)
            renameSync(child, join(root, `.wipe-${randomBytes(8).toString('hex')}`))
          } else unlinkSync(child)
        }
      }
      rmdirSync(path)
    }
  }
}

/** Creates the parents of `relative` under `root` (real directories only) and returns its path. */
function placeUnder(root: string, relative: string): string {
  const parts = relative.split('/')
  let at = root
  for (const part of parts.slice(0, -1)) {
    at = join(at, part)
    if (!lstatOrNull(at)) mkdirSync(at, { mode: 0o750 })
    if (!lstatSync(at).isDirectory()) throw new Error(`${relative}: a parent is not a directory`)
  }
  return join(root, ...parts)
}

/**
 * Regular files below `dir`, as paths relative to the slot's `out` (`<prefix>/...`), walked
 * without following links and within `bounds`. Links, other kinds and names the queue cannot
 * record are left out, as the supervisor leaves them out.
 */
function walkRegular(
  dir: string,
  prefix: string,
  bounds: { maxDepth: number; maxEntries: number; maxFiles: number },
): { relative: string; size: number }[] | { over: string } {
  const files: { relative: string; size: number }[] = []
  const stack = [{ path: dir, relative: prefix, depth: 0 }]
  let seen = 0
  while (stack.length) {
    const { path, relative, depth } = stack.pop()!
    let directory: ReturnType<typeof opendirSync>
    try {
      directory = opendirSync(path, { bufferSize: 64 })
    } catch {
      continue
    }
    try {
      while (true) {
        const entry = directory.readSync()
        if (!entry) break
        const name = entry.name
        if (++seen > bounds.maxEntries) return { over: `more than ${bounds.maxEntries} entries` }
        const stats = lstatOrNull(join(path, name))
        const child = `${relative}/${name}`
        if (!stats || stats.isSymbolicLink() || !isRecordablePath(child)) continue
        if (stats.isDirectory()) {
          if (depth + 1 > bounds.maxDepth)
            return { over: `nested deeper than ${bounds.maxDepth} levels` }
          stack.push({ path: join(path, name), relative: child, depth: depth + 1 })
        } else if (stats.isFile()) {
          files.push({ relative: child, size: stats.size })
          if (files.length > bounds.maxFiles) return { over: `more than ${bounds.maxFiles} files` }
        }
      }
    } catch {
      return { over: 'could not read a directory' }
    } finally {
      directory.closeSync()
    }
  }
  return files.sort((a, b) => (a.relative < b.relative ? -1 : 1))
}

/**
 * Copies at most `maxBytes` of a regular file to a new file, without following a link at either
 * end and without blocking on a FIFO. Null when the source is not a regular file.
 */
async function copyFile(
  from: string,
  to: string,
  maxBytes: number,
): Promise<{ bytes: number; sha256: string } | null> {
  let source: Awaited<ReturnType<typeof open>>
  try {
    source = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return null
  }
  try {
    if (!(await source.stat()).isFile()) return null
    const target = await open(
      to,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o640,
    )
    try {
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(1024 * 1024)
      let bytes = 0
      while (bytes < maxBytes) {
        const { bytesRead } = await source.read(
          buffer,
          0,
          Math.min(buffer.length, maxBytes - bytes),
          null,
        )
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

async function writeNew(path: string, data: Buffer): Promise<void> {
  const file = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o640,
  )
  try {
    await file.write(data)
  } finally {
    await file.close()
  }
}

/**
 * PID 1 of the import worker container: one generation, at most one job, then exit.
 *
 *   node entrypoint.mjs --in /slot/in --out /slot/out --routes /opt/import-worker/routes.json
 *                       [--poll-ms 200] [--heartbeat-ms 1000]
 *
 * It owns no database, no lease and no network. It waits for the application to publish an epoch
 * in `in`, announces itself (opens the epoch's liveness FIFO for reading, writes `ready-<epoch>`
 * with its self-check), runs the one job the application hands it with `go.json`, stops the
 * converter's whole tree, writes `status.json` and exits. Because it is the namespace's init, its
 * exit ends every process left in the container, including descendants that called `setsid`, and
 * a converter can neither kill nor stop it (the kernel drops SIGKILL and SIGSTOP sent to init from
 * inside its own namespace). The restart policy starts the next generation.
 *
 * The wall time is its own: it stops the converter at the go's deadline even if the application
 * has died. Cancellation is a file in the read-only `in` mount, so no Docker socket is involved and
 * a converter cannot remove it. The protocol is in `./protocol.ts`; the application side is
 * `../slot-runner.ts`.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statfsSync,
  statSync,
  writeSync,
} from 'node:fs'
import { networkInterfaces } from 'node:os'
import { extname, join } from 'node:path'
import {
  aliveFifoName,
  type CancelFile,
  DEADLINE_MARGIN_MS,
  type GoFile,
  IN_FILES,
  MAX_GRACE_MS,
  MAX_REQUEST_BYTES,
  MAX_SYSTEM_FILE_BYTES,
  OUT_FILES,
  parseCancel,
  parseEpoch,
  parseGo,
  readJson,
  readSmallFile,
  readyFileName,
  type SelfCheck,
  SLOT_PROTOCOL,
  type StatusFile,
  WALL_TIME_CEILING_MS,
  type WorkerOutcome,
  type WorkerPhase,
  writeJsonAtomically,
} from './protocol'

// ---------------------------------------------------------------- arguments

function parseArguments(argv: readonly string[]) {
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!
    const value = argv[i + 1]
    if (!['--in', '--out', '--routes', '--poll-ms', '--heartbeat-ms'].includes(flag))
      throw new Error(`unknown argument ${flag}`)
    if (value === undefined) throw new Error(`${flag} needs a value`)
    values.set(flag, value)
  }
  const required = (flag: string) => {
    const v = values.get(flag)
    if (!v) throw new Error(`${flag} is required`)
    return v
  }
  const ms = (flag: string, fallback: number) => {
    const v = Number(values.get(flag) ?? fallback)
    if (!Number.isSafeInteger(v) || v < 10 || v > 60_000) throw new Error(`${flag} is not valid`)
    return v
  }
  return {
    inDir: required('--in'),
    outDir: required('--out'),
    routesFile: required('--routes'),
    pollMs: ms('--poll-ms', 200),
    heartbeatMs: ms('--heartbeat-ms', 1000),
  }
}

const args = parseArguments(process.argv.slice(2))
const inPath = (name: string) => join(args.inDir, name)
const outPath = (name: string) => join(args.outDir, name)
const bootId = randomBytes(16).toString('hex')
const say = (message: string) =>
  process.stderr.write(`import worker ${bootId.slice(0, 8)}: ${message}\n`)

// ---------------------------------------------------------------- routes

interface Route {
  readonly name: string
  /** Lower-case, with the dot: the primary file's extensions this route reads under `auto`. */
  readonly extensions: readonly string[]
  /** A fixed argument vector; nothing from the request is ever added to it. */
  readonly argv: readonly [string, ...string[]]
  readonly env: Readonly<Record<string, string>>
}

/** The image's route table. The request chooses a route by name or by format, never an argv. */
function loadRoutes(file: string): { routes: Route[]; problem: string | null } {
  try {
    const table = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (
      typeof table !== 'object' ||
      table === null ||
      (table as { protocol?: unknown }).protocol !== SLOT_PROTOCOL
    )
      return { routes: [], problem: 'the route table has no protocol 1 header' }
    const entries = (table as { routes?: unknown }).routes
    if (typeof entries !== 'object' || entries === null || Array.isArray(entries))
      return { routes: [], problem: 'the route table has no routes object' }
    const routes: Route[] = []
    for (const [name, value] of Object.entries(entries)) {
      const r = value as { extensions?: unknown; argv?: unknown; env?: unknown }
      const strings = (v: unknown): v is string[] =>
        Array.isArray(v) && v.every((s) => typeof s === 'string' && s.length > 0)
      if (!strings(r.extensions) || !strings(r.argv) || !r.argv[0]!.startsWith('/'))
        return { routes: [], problem: `route ${name} is not well-formed` }
      const env = (r.env ?? {}) as Record<string, unknown>
      if (typeof env !== 'object' || Object.values(env).some((v) => typeof v !== 'string'))
        return { routes: [], problem: `route ${name} has a malformed env` }
      routes.push({
        name,
        extensions: r.extensions.map((e) => e.toLowerCase()),
        argv: r.argv as [string, ...string[]],
        env: env as Record<string, string>,
      })
    }
    return { routes, problem: null }
  } catch (error) {
    return { routes: [], problem: `the route table could not be read: ${(error as Error).message}` }
  }
}

const table = loadRoutes(args.routesFile)

// ---------------------------------------------------------------- self-check

const TMPFS_MAGIC = 0x01021994
const SYSTEM_MOUNTS =
  /^(\/|\/proc(\/.*)?|\/sys(\/.*)?|\/dev(\/.*)?|\/etc\/(hosts|hostname|resolv\.conf))$/
/**
 * Variables a worker container may carry. The application's are never among them.
 * `UV_USE_IO_URING` is a libuv setting some runtimes add to emulated amd64 containers (OrbStack's
 * Rosetta); it carries nothing of the application's.
 */
const ENVIRONMENT_ALLOWED = new Set([
  'PATH',
  'HOME',
  'HOSTNAME',
  'LANG',
  'TERM',
  'NODE_VERSION',
  'YARN_VERSION',
  'UV_USE_IO_URING',
])
const RUNTIME_SOCKETS = [
  '/var/run/docker.sock',
  '/run/docker.sock',
  '/run/containerd/containerd.sock',
  '/var/run/podman/podman.sock',
  '/run/podman/podman.sock',
]
const PRLIMIT = '/usr/bin/prlimit'

/**
 * A kernel file's text, read to its end within a cap (they report a size of 0). A file that cannot
 * be read throws, so a self-check that needs it fails closed.
 */
const systemText = (path: string) => {
  const data = readSmallFile(path, MAX_SYSTEM_FILE_BYTES)
  if (!data) throw new Error(`${path} could not be read`)
  return data.toString('utf8')
}

const statusField = (field: string) => {
  const text = systemText('/proc/self/status')
  return new RegExp(`^${field}:\\s+(\\S+)`, 'm').exec(text)?.[1] ?? null
}

function mountTable(): { point: string; options: string[] }[] {
  return systemText('/proc/self/mountinfo')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const fields = line.split(' ')
      return { point: fields[4]!.replace(/\\040/g, ' '), options: fields[5]!.split(',') }
    })
}

/**
 * The checks a converter's sandbox must pass before any job, run from inside it. Each one fails
 * closed: an error while checking is a failure. The names are `WORKER_SELF_CHECKS`.
 */
function selfCheck(): SelfCheck[] {
  const check = (name: string, test: () => string | null): SelfCheck => {
    try {
      const problem = test()
      return { name, passed: problem === null, detail: problem ?? 'ok' }
    } catch (error) {
      return { name, passed: false, detail: `could not check: ${(error as Error).message}` }
    }
  }
  return [
    check('pid-1', () =>
      process.pid === 1
        ? null
        : `pid ${process.pid}: the worker must be the namespace's init (no init: true)`,
    ),
    // The kernel gives a task's /proc files to root once it is not dumpable.
    check('not-dumpable', () =>
      statSync('/proc/self/environ').uid === 0
        ? null
        : 'PID 1 is dumpable, so a converter of its uid could trace it (start node through the image entrypoint)',
    ),
    check('not-root', () => (process.getuid?.() === 0 ? 'runs as root' : null)),
    check('no-capabilities', () => {
      const held = ['CapEff', 'CapPrm', 'CapAmb'].filter(
        (f) => BigInt(`0x${statusField(f)}`) !== 0n,
      )
      return held.length ? `holds capabilities (${held.join(', ')})` : null
    }),
    check('no-new-privileges', () =>
      statusField('NoNewPrivs') === '1' ? null : 'NoNewPrivs is not set',
    ),
    check('seccomp', () => (statusField('Seccomp') === '2' ? null : 'no seccomp filter')),
    check('no-network', () => {
      const external = Object.values(networkInterfaces())
        .flat()
        .filter((i) => i && !i.internal)
      return external.length ? `${external.length} non-loopback interface address(es)` : null
    }),
    check('read-only-root', () => {
      const root = mountTable().find((m) => m.point === '/')
      return root?.options.includes('ro') ? null : 'the root filesystem is writable'
    }),
    check('slot-mounts-only', () => {
      const mounts = mountTable()
      const extra = mounts
        .map((m) => m.point)
        .filter((p) => !SYSTEM_MOUNTS.test(p) && p !== args.inDir && p !== args.outDir)
      if (extra.length) return `unexpected mounts: ${extra.join(', ')}`
      const input = mounts.find((m) => m.point === args.inDir)
      if (!input) return `${args.inDir} is not a mount`
      if (!input.options.includes('ro')) return `${args.inDir} is not mounted read-only`
      if (!mounts.some((m) => m.point === args.outDir)) return `${args.outDir} is not a mount`
      return null
    }),
    check('out-is-tmpfs', () =>
      Number(statfsSync(args.outDir).type) === TMPFS_MAGIC ? null : `${args.outDir} is not a tmpfs`,
    ),
    check('environment', () => {
      const extra = Object.keys(process.env).filter((k) => !ENVIRONMENT_ALLOWED.has(k))
      return extra.length ? `unexpected variables: ${extra.sort().join(', ')}` : null
    }),
    check('no-runtime-socket', () => {
      const present = RUNTIME_SOCKETS.filter((p) => existsSync(p))
      if (present.length) return `runtime sockets present: ${present.join(', ')}`
      if (/docker\.sock|containerd\.sock|podman\.sock/.test(systemText('/proc/net/unix')))
        return 'a runtime socket is open'
      return 'DOCKER_HOST' in process.env ? 'DOCKER_HOST is set' : null
    }),
    check('cgroup-limits', () => {
      const read = (f: string) => systemText(`/sys/fs/cgroup/${f}`).trim()
      const unlimited = ['memory.max', 'pids.max'].filter((f) => read(f) === 'max')
      if (read('cpu.max').startsWith('max ')) unlimited.push('cpu.max')
      return unlimited.length ? `no limit: ${unlimited.join(', ')}` : null
    }),
    check('rlimit-tool', () => {
      accessSync(PRLIMIT, constants.X_OK)
      return null
    }),
    check('routes', () => table.problem),
  ]
}

// ---------------------------------------------------------------- the generation

type State =
  | { kind: 'silent' }
  | { kind: 'announced'; epoch: string; aliveFd: number }
  | { kind: 'running'; epoch: string; go: GoFile; job: Job }
  | { kind: 'ending' }

interface Job {
  child: ChildProcess | null
  startedAt: number | null
  leaderExit: { code: number | null; signal: string | null } | null
  cpuBaseline: number | null
}

let state: State = { kind: 'silent' }
let lastHeartbeat = 0
const checks = selfCheck()
say(
  `started; self-check ${checks.every((c) => c.passed) ? 'passed' : 'FAILED'}; routes ${table.routes.map((r) => r.name).join(', ') || 'none'}`,
)

const heartbeat = (epoch: string, attemptId: string | null, phase: WorkerPhase) => {
  try {
    // Never removes what a converter planted at the name: that could keep this process busy.
    writeJsonAtomically(
      outPath(OUT_FILES.heartbeat),
      {
        protocol: SLOT_PROTOCOL,
        epoch,
        bootId,
        attemptId,
        phase,
        at: Date.now(),
      },
      { replace: 'file-only' },
    )
    lastHeartbeat = Date.now()
  } catch {
    // A full or tampered `out` is the converter's doing; the FIFO, not this file, is liveness.
  }
}

/**
 * Appends a line to `logs/worker.log`, which the application copies with the converter's logs.
 * Opened without blocking and written only if it is a regular file: a FIFO planted there by the
 * converter must not stall this process, whose event loop also keeps the wall time.
 */
const workerLog = (line: string) => {
  try {
    mkdirSync(outPath(OUT_FILES.logs), { recursive: true, mode: 0o700 })
    const fd = openSync(
      join(args.outDir, OUT_FILES.logs, OUT_FILES.workerLog),
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    )
    try {
      if (fstatSync(fd).isFile())
        writeSync(fd, `${new Date().toISOString()} ${line.slice(0, 500)}\n`)
    } finally {
      closeSync(fd)
    }
  } catch {}
}

/**
 * Announce only an epoch for which no attempt was handed over or cancelled yet: a go or a cancel
 * in `in` means the application gave that epoch to some generation, and only a fresh epoch,
 * published after the application has seen every holder of the old FIFO gone and wiped `out`,
 * starts clean. (Announcing beside a leftover cancel would only exit again, in a restart loop.)
 */
function trySilent() {
  if (existsSync(inPath(IN_FILES.go)) || existsSync(inPath(IN_FILES.cancel))) return
  const published = parseEpoch(readJson(inPath(IN_FILES.epoch)))
  if (!published) return
  const fifo = inPath(aliveFifoName(published.epoch))
  let aliveFd: number
  try {
    if (!lstatSync(fifo).isFIFO()) return
    aliveFd = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  } catch {
    return
  }
  state = { kind: 'announced', epoch: published.epoch, aliveFd }
  writeJsonAtomically(outPath(readyFileName(published.epoch)), {
    protocol: SLOT_PROTOCOL,
    epoch: published.epoch,
    bootId,
    startedAt: Date.now(),
    routes: table.routes.map((r) => r.name),
    selfCheck: checks,
  })
  heartbeat(published.epoch, null, 'idle')
  say('ready')
}

function tryAnnounced(epoch: string) {
  const published = parseEpoch(readJson(inPath(IN_FILES.epoch)))
  if (published?.epoch !== epoch) return finishIdle('the epoch changed under an announced worker')
  if (existsSync(inPath(IN_FILES.cancel))) return finishIdle('cancelled while idle')
  if (!existsSync(inPath(IN_FILES.go))) {
    if (Date.now() - lastHeartbeat >= args.heartbeatMs) heartbeat(epoch, null, 'idle')
    return
  }
  const go = parseGo(readJson(inPath(IN_FILES.go)))
  // A go meant for another generation: this one cannot be trusted to be the clean idle worker the
  // application expects, so it ends and lets the application publish a fresh epoch.
  if (!go || go.epoch !== epoch || go.bootId !== bootId)
    return finishIdle('a go for another worker')
  startJob(epoch, go)
}

interface Request {
  attemptId: string
  route: string
  primaryPath: string
  wallTimeMs: number
  cpuTimeMs: number
  openFiles: number
  logBytes: number
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined

/** The fields of `request.json` the worker needs; the adapter validates the whole request. */
function readRequest(): Request | null {
  const value = readJson(inPath(IN_FILES.request), MAX_REQUEST_BYTES)
  const entries = field(field(value, 'manifest'), 'entries')
  const primary = Array.isArray(entries)
    ? entries.filter((e) => field(e, 'role') === 'primary')
    : []
  const primaryPath = field(primary[0], 'path')
  const attemptId = field(value, 'attemptId')
  const route = field(value, 'route')
  const limits = field(value, 'limits')
  const limit = (key: string) => {
    const v = field(limits, key)
    return Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : null
  }
  const [wallTimeMs, cpuTimeMs, openFiles, logBytes] = [
    limit('wallTimeMs'),
    limit('cpuTimeMs'),
    limit('openFiles'),
    limit('logBytes'),
  ]
  if (primary.length !== 1 || typeof primaryPath !== 'string') return null
  if (typeof attemptId !== 'string' || typeof route !== 'string') return null
  if (!wallTimeMs || !cpuTimeMs || !openFiles || !logBytes) return null
  return {
    attemptId,
    route,
    primaryPath,
    wallTimeMs: Math.min(wallTimeMs, WALL_TIME_CEILING_MS),
    cpuTimeMs,
    openFiles,
    logBytes,
  }
}

function resolveRoute(request: Request): Route | null {
  if (request.route !== 'auto') return table.routes.find((r) => r.name === request.route) ?? null
  const extension = extname(request.primaryPath).toLowerCase()
  return table.routes.find((r) => r.extensions.includes(extension)) ?? null
}

const cgroupNumber = (file: string, key?: string): number | null => {
  try {
    const text = systemText(`/sys/fs/cgroup/${file}`)
    const value = key ? new RegExp(`^${key} (\\d+)$`, 'm').exec(text)?.[1] : text.trim()
    return value && /^\d+$/.test(value) ? Number(value) : null
  } catch {
    return null
  }
}

function startJob(epoch: string, go: GoFile) {
  // The liveness FIFO stays open, unread, until this process exits.
  const job: Job = { child: null, startedAt: null, leaderExit: null, cpuBaseline: null }
  state = { kind: 'running', epoch, go, job }
  heartbeat(epoch, go.attemptId, 'running')
  if (Date.now() > go.startBy) return finish('refused', 'the go arrived after its start-by time')
  const request = readRequest()
  if (!request || request.attemptId !== go.attemptId)
    return finish('refused', 'request.json is missing, malformed or for another attempt')
  const route = resolveRoute(request)
  if (!route)
    return finish(
      'no-route',
      `no converter for route ${request.route} (${extname(request.primaryPath) || 'no extension'}) in this image`,
    )
  for (const dir of [OUT_FILES.scratch, OUT_FILES.output, OUT_FILES.logs]) {
    try {
      mkdirSync(outPath(dir), { mode: 0o700 })
    } catch (error) {
      if (!(dir === OUT_FILES.logs && (error as NodeJS.ErrnoException).code === 'EEXIST'))
        return finish(
          'refused',
          `out/${dir} could not be created: ${(error as NodeJS.ErrnoException).code}`,
        )
    }
  }

  // The worker's own wall time: the go's deadline, never later than the contract allows.
  const ceiling =
    Date.now() + request.wallTimeMs + Math.min(go.killGraceMs, MAX_GRACE_MS) + DEADLINE_MARGIN_MS
  const deadline = Math.min(go.deadline, ceiling)
  setTimeout(() => finish('timeout'), Math.max(0, deadline - Date.now()))

  const scratch = outPath(OUT_FILES.scratch)
  const env = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: scratch,
    TMPDIR: scratch,
    LANG: 'C.UTF-8',
    IMPORT_REQUEST_FILE: inPath(IN_FILES.request),
    IMPORT_INPUT_ROOT: inPath(IN_FILES.input),
    IMPORT_ATTEMPT_ROOT: args.outDir,
    ...route.env,
  }
  const cpuSeconds = Math.max(1, Math.ceil(request.cpuTimeMs / 1000))
  const argv: string[] = existsSync(PRLIMIT)
    ? [
        PRLIMIT,
        `--cpu=${cpuSeconds}:${cpuSeconds + 5}`,
        `--nofile=${request.openFiles}:${request.openFiles}`,
        '--core=0:0',
        '--',
        ...route.argv,
      ]
    : [...route.argv]
  job.cpuBaseline = cgroupNumber('cpu.stat', 'usage_usec')
  job.startedAt = Date.now()
  let child: ChildProcess
  try {
    child = spawn(argv[0]!, argv.slice(1), {
      cwd: scratch,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    return finish('exited', `the converter could not start: ${(error as Error).message}`, {
      code: 127,
      signal: null,
    })
  }
  job.child = child
  const capBytes = Math.min(256 * 1024, Math.floor(request.logBytes / 4))
  capture(child.stdout!, OUT_FILES.stdoutLog, capBytes)
  capture(child.stderr!, OUT_FILES.stderrLog, capBytes)
  child.once('error', (error) =>
    finish(
      'exited',
      `the converter could not start: ${(error as NodeJS.ErrnoException).code ?? error.message}`,
      {
        code: 127,
        signal: null,
      },
    ),
  )
  child.once('exit', (code, signal) => {
    job.leaderExit = { code, signal }
    finish('exited')
  })
  say(`running route ${route.name}`)
}

/** Copies at most `capBytes` of a converter stream into `logs/`, and counts the rest. */
function capture(stream: NodeJS.ReadableStream, name: string, capBytes: number) {
  let fd: number | null = null
  try {
    fd = openSync(
      join(args.outDir, OUT_FILES.logs, name),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
  } catch {}
  let written = 0
  let dropped = 0
  stream.on('data', (chunk: Buffer) => {
    const room = Math.max(0, capBytes - written)
    if (fd !== null && room > 0) {
      try {
        writeSync(fd, chunk, 0, Math.min(room, chunk.length))
      } catch {}
    }
    written += Math.min(room, chunk.length)
    dropped += chunk.length - Math.min(room, chunk.length)
  })
  stream.on('end', () => {
    if (fd === null) return
    try {
      if (dropped) writeSync(fd, `\n[import worker: ${dropped} more bytes were not kept]\n`)
      closeSync(fd)
    } catch {}
    fd = null
  })
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const groupAlive = (pgid: number) => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Every process in this PID namespace except PID 1 itself, as long as PID 1 is the namespace's
 * init. Never anywhere else: outside its own container this would be every process of the uid.
 */
function namespaceProcesses(): number[] {
  if (process.pid !== 1) return []
  const pids: number[] = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || name === '1') continue
    try {
      if (/^State:\s+Z/m.test(systemText(`/proc/${name}/status`))) continue
      pids.push(Number(name))
    } catch {}
  }
  return pids
}

let ending = false

/**
 * Ends the job: SIGTERM to the converter's group, the grace, SIGKILL, then a sweep of every other
 * process in the namespace (a descendant that called `setsid` left the group), then `status.json`,
 * then exit. Exiting ends anything the sweep missed.
 */
async function finish(
  outcome: WorkerOutcome,
  detail?: string,
  override?: { code: number | null; signal: string | null },
  graceMs?: number,
) {
  if (ending) return
  ending = true
  const running = state.kind === 'running' ? state : null
  state = { kind: 'ending' }
  if (!running) return process.exit(0)
  const { epoch, go, job } = running
  heartbeat(epoch, go.attemptId, 'stopping')
  if (detail) workerLog(detail)
  const pgid = job.child?.pid
  if (pgid !== undefined) {
    // After the converter's own exit there is nothing to wait for: the rest of its group goes now.
    const grace = outcome === 'exited' ? 0 : Math.min(graceMs ?? go.killGraceMs, MAX_GRACE_MS)
    try {
      process.kill(-pgid, outcome === 'exited' ? 'SIGKILL' : 'SIGTERM')
    } catch {}
    const until = Date.now() + grace
    while (groupAlive(pgid) && Date.now() < until) await sleep(20)
    try {
      process.kill(-pgid, 'SIGKILL')
    } catch {}
  }
  let left: number | null = null
  if (process.pid === 1) {
    for (let round = 0; round < 20; round++) {
      const pids = namespaceProcesses()
      if (!pids.length) break
      for (const pid of pids)
        try {
          process.kill(pid, 'SIGKILL')
        } catch {}
      await sleep(50)
    }
    left = namespaceProcesses().length
  }
  if (outcome === 'timeout') workerLog('the wall time ran out; the converter was stopped')
  const cpu = cgroupNumber('cpu.stat', 'usage_usec')
  const status: StatusFile = {
    protocol: SLOT_PROTOCOL,
    epoch,
    bootId,
    attemptId: go.attemptId,
    outcome,
    code: override?.code ?? job.leaderExit?.code ?? null,
    signal: override?.signal ?? job.leaderExit?.signal ?? (outcome === 'exited' ? null : 'SIGKILL'),
    startedAt: job.startedAt,
    endedAt: Date.now(),
    peakMemoryBytes: cgroupNumber('memory.peak'),
    cpuTimeMs:
      cpu !== null && job.cpuBaseline !== null ? Math.round((cpu - job.cpuBaseline) / 1000) : null,
    leftAfterSweep: left,
  }
  try {
    writeJsonAtomically(outPath(OUT_FILES.status), status)
  } catch (error) {
    say(`status.json could not be written: ${(error as NodeJS.ErrnoException).code ?? 'error'}`)
  }
  say(`job ended (${outcome}); exiting`)
  process.exit(0)
}

function finishIdle(reason: string) {
  say(`${reason}; exiting`)
  process.exit(0)
}

function tick() {
  try {
    if (state.kind === 'silent') trySilent()
    else if (state.kind === 'announced') tryAnnounced(state.epoch)
    else if (state.kind === 'running') {
      const { epoch, go } = state
      if (existsSync(inPath(IN_FILES.cancel))) {
        const cancel: CancelFile | null = parseCancel(readJson(inPath(IN_FILES.cancel)))
        // A cancel that cannot be read still stops the job: stopping is the safe reading.
        void finish('cancelled', 'cancelled by the application', undefined, cancel?.graceMs)
        return
      }
      if (Date.now() - lastHeartbeat >= args.heartbeatMs) heartbeat(epoch, go.attemptId, 'running')
    }
  } catch (error) {
    say(`error: ${(error as Error).message}`)
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    if (state.kind === 'running') void finish('cancelled', `stopped by ${signal}`)
    else finishIdle(`stopped by ${signal}`)
  })

setInterval(tick, args.pollMs)
tick()

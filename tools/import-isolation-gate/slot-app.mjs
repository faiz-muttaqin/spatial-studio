// Stand-in for the application's side of the import worker's slot protocol, as launch.mjs stands
// in for a supervisor: the product's side is packages/mcp/src/imports/worker/slot-runner.ts, and
// the protocol is packages/mcp/src/imports/worker/slot/protocol.ts. It runs inside a helper
// container that mounts the slot's two volumes read-write at /slot-app/in and /slot-app/out, as the
// editor would, and prints one JSON line per operation.
//
//   node slot-app.mjs <operation> <base64 json>
//   operations: epoch | wait-ready | stage | mkdirs | clear-out | go | cancel | wait-gone |
//               wait-phase | wait-text | read | list
import { spawnSync } from 'node:child_process'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'

const IN = '/slot-app/in'
const OUT = '/slot-app/out'
const [op, raw] = process.argv.slice(2)
const args = JSON.parse(Buffer.from(raw ?? 'e30=', 'base64').toString('utf8'))
const print = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const where = (path) => (path.startsWith('in/') ? join(IN, path.slice(3)) : join(OUT, path.slice(4)))

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}
const writeJson = (path, value) => {
  const temporary = `${path}.${randomBytes(4).toString('hex')}.partial`
  writeFileSync(temporary, JSON.stringify(value))
  renameSync(temporary, path)
}

/** As the product does: ENXIO on a non-blocking open for writing means no reader is left. */
function alive(epoch) {
  let fd
  try {
    fd = openSync(join(IN, `alive-${epoch}`), constants.O_WRONLY | constants.O_NONBLOCK)
  } catch (e) {
    if (e.code === 'ENXIO' || e.code === 'ENOENT') return false
    throw e
  }
  try {
    return fstatSync(fd).isFIFO()
  } finally {
    closeSync(fd)
  }
}

async function until(test, timeoutMs) {
  const start = Date.now()
  for (;;) {
    const value = test()
    if (value) return { value, waitedMs: Date.now() - start }
    if (Date.now() - start >= timeoutMs) return { value: null, waitedMs: Date.now() - start }
    await sleep(50)
  }
}

/** Every file under in/input, as a valid manifest (RFC 8785: the keys sort, the values are JSON). */
function manifestOf(primary) {
  const entries = []
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, name.name)
      const relative = prefix ? `${prefix}/${name.name}` : name.name
      if (name.isDirectory()) walk(path, relative)
      else {
        const data = readFileSync(path)
        entries.push({
          bytes: data.length,
          path: relative,
          role: relative === primary ? 'primary' : 'dependency',
          sha256: createHash('sha256').update(data).digest('hex'),
        })
      }
    }
  }
  walk(join(IN, 'input'), '')
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
  const canonical = `{"entries":[${entries
    .map((e) => `{"bytes":${e.bytes},"path":${JSON.stringify(e.path)},"role":"${e.role}","sha256":"${e.sha256}"}`)
    .join(',')}],"manifestVersion":1}`
  return {
    manifestVersion: 1,
    entries,
    manifestSha256: createHash('sha256').update(canonical).digest('hex'),
  }
}

function stage(files) {
  mkdirSync(join(IN, 'input'), { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(join(IN, 'input', name), content)
}

switch (op) {
  case 'epoch': {
    // Only after every reader of the previous epoch's FIFO is gone, which the caller checked.
    const old = readJson(join(IN, 'epoch.json'))?.epoch
    if (old && alive(old)) throw new Error('the previous generation is still alive')
    rmSync(join(IN, 'epoch.json'), { force: true })
    for (const root of [IN, OUT])
      for (const name of readdirSync(root)) rmSync(join(root, name), { recursive: true, force: true })
    const epoch = randomBytes(16).toString('hex')
    const made = spawnSync('mkfifo', ['-m', '600', join(IN, `alive-${epoch}`)])
    if (made.status !== 0) throw new Error('mkfifo failed')
    writeJson(join(IN, 'epoch.json'), { protocol: 1, epoch })
    print({ epoch })
    break
  }
  case 'wait-ready': {
    const { value, waitedMs } = await until(() => {
      const ready = readJson(join(OUT, `ready-${args.epoch}.json`))
      return ready?.epoch === args.epoch && alive(args.epoch) ? ready : null
    }, args.timeoutMs)
    print({ ready: value, waitedMs })
    break
  }
  case 'stage':
    stage(args.files)
    print({ staged: Object.keys(args.files) })
    break
  case 'mkdirs':
    for (const d of ['scratch', 'output', 'logs']) mkdirSync(join(OUT, d), { recursive: true })
    print({ ok: true })
    break
  case 'clear-out':
    for (const d of ['scratch', 'output', 'logs', 'status.json', 'result.json'])
      rmSync(join(OUT, d), { recursive: true, force: true })
    print({ ok: true })
    break
  case 'go': {
    stage(args.files)
    const now = Date.now()
    const limits = { wallTimeMs: args.wallTimeMs, cpuTimeMs: 600_000, openFiles: 1024, logBytes: 1048576 }
    // `full`: a request a converter adapter accepts (P11 runs the real Blender adapter); otherwise
    // only what the worker itself reads.
    writeJson(
      join(IN, 'request.json'),
      args.request === 'full'
        ? {
            contractVersion: '1.0',
            jobId: 'gate',
            attemptId: args.attemptId,
            manifest: manifestOf(args.primary),
            route: 'auto',
            profile: 'balanced',
            limits: {
              ...limits,
              memoryBytes: 2 * 1024 ** 3,
              maxProcesses: 128,
              scratchBytes: 1024 ** 3,
              outputBytes: 80 * 1024 ** 2,
            },
            capabilities: { selfHostedViewerDecoders: false },
            applicationGitSha: '0'.repeat(40),
          }
        : {
            contractVersion: '1.0',
            attemptId: args.attemptId,
            route: 'auto',
            manifest: { entries: [{ path: args.primary, role: 'primary' }] },
            limits,
          },
    )
    writeJson(join(IN, 'go.json'), {
      protocol: 1,
      epoch: args.epoch,
      bootId: args.bootId,
      attemptId: args.attemptId,
      startBy: now + 15_000,
      deadline: now + (args.deadlineInMs ?? args.wallTimeMs + args.killGraceMs + 5000),
      killGraceMs: args.killGraceMs,
    })
    print({ handedOverAt: now })
    break
  }
  case 'cancel':
    writeJson(join(IN, 'cancel.json'), {
      protocol: 1,
      epoch: args.epoch,
      attemptId: args.attemptId,
      graceMs: args.graceMs,
    })
    print({ cancelledAt: Date.now() })
    break
  case 'wait-gone': {
    const { value, waitedMs } = await until(() => !alive(args.epoch), args.timeoutMs)
    print({ gone: Boolean(value), waitedMs, status: readJson(join(OUT, 'status.json')) })
    break
  }
  case 'wait-phase': {
    const { value, waitedMs } = await until(() => {
      const beat = readJson(join(OUT, 'heartbeat.json'))
      return beat?.attemptId === args.attemptId && beat.phase === args.phase ? beat : null
    }, args.timeoutMs)
    print({ heartbeat: value, waitedMs })
    break
  }
  case 'wait-text': {
    const path = where(args.path)
    const { value, waitedMs } = await until(() => {
      const text = existsSync(path) ? readFileSync(path, 'utf8').slice(0, 65536) : ''
      return text.includes(args.text) ? text : null
    }, args.timeoutMs)
    print({ text: value, waitedMs })
    break
  }
  case 'read': {
    const path = where(args.path)
    print({ text: existsSync(path) && existsSync(dirname(path)) ? readFileSync(path, 'utf8').slice(0, 65536) : null })
    break
  }
  case 'list': {
    const path = where(args.path)
    print({ names: existsSync(path) ? readdirSync(path) : [] })
    break
  }
  default:
    throw new Error(`unknown operation ${op}`)
}

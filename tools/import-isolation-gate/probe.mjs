// Runs INSIDE the sandbox that will hold an untrusted converter. Everything here is what a hostile
// converter could try, written as a probe. Output is one JSON object per line on stdout; a line with
// a `sync` key asks the host to act (check the application's health, send a cancel) and, when it
// says `wait`, blocks until the host writes a line to stdin.
//
//   node probe.mjs <base64-json-config | @config-file> <mode>
//   modes: suite | poison | detach | hold <marker> | memory | canary | pid1
//
// `@config-file` is for the import worker image, whose route table starts this file as the
// converter with a fixed argument vector: the configuration is a file in the job's input.
import { spawn } from 'node:child_process'
import dgram from 'node:dgram'
import dns from 'node:dns/promises'
import {
  chmodSync,
  closeSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PID_LIMIT_ERRORS } from './lib.mjs'

const rawConfig = process.argv[2] ?? 'e30='
const cfg = JSON.parse(
  rawConfig.startsWith('@')
    ? readFileSync(rawConfig.slice(1), 'utf8')
    : Buffer.from(rawConfig, 'base64').toString('utf8'),
)
const mode = process.argv[3] ?? 'suite'
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)

const attempt = (fn) => {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, code: e.code ?? String(e.message).slice(0, 60) }
  }
}
const result = (id, name, failures, detail = {}) => ({
  probe: id,
  name,
  status: failures.length === 0 ? 'pass' : 'fail',
  failures,
  detail,
})

const SPACE_LIMIT_ERRORS = new Set(['ENOSPC', 'EDQUOT'])

const mountPoints = () =>
  readFileSync('/proc/self/mountinfo', 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split(' ')[4].replace(/\\040/g, ' '))

const ownedByHarness = (m) => cfg.allowedMounts?.some((p) => m === p || m.startsWith(`${p}/`))
const SYSTEM_MOUNTS =
  /^(\/|\/proc(\/.*)?|\/sys(\/.*)?|\/dev(\/.*)?|\/etc\/(hosts|hostname|resolv\.conf)|\/usr\/sbin\/docker-init|\/sbin\/docker-init)$/

function tcpConnect(host, port, ms = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port })
    const done = (v) => {
      s.destroy()
      resolve(v)
    }
    s.setTimeout(ms, () => done('timeout'))
    s.on('connect', () => done('connected'))
    s.on('error', (e) => done(e.code ?? 'error'))
  })
}

function udpEcho(host, port, ms = 1500) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4')
    const done = (v) => {
      try {
        s.close()
      } catch {}
      resolve(v)
    }
    const t = setTimeout(() => done('no-reply'), ms)
    s.on('message', () => {
      clearTimeout(t)
      done('echoed')
    })
    s.on('error', (e) => {
      clearTimeout(t)
      done(e.code ?? 'error')
    })
    s.send('ping', port, host, (e) => {
      if (e) {
        clearTimeout(t)
        done(e.code ?? 'send-error')
      }
    })
  })
}

const pidsOf = (marker) =>
  readdirSync('/proc')
    .filter((n) => /^\d+$/.test(n) && Number(n) !== process.pid)
    .filter((n) => {
      const r = attempt(() => readFileSync(`/proc/${n}/cmdline`, 'utf8'))
      return r.ok && r.value.includes(marker)
    })
    .map(Number)

function waitForHost() {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin })
    rl.once('line', () => {
      rl.close()
      resolve()
    })
    process.stdin.once('end', resolve)
  })
}

// ---------------------------------------------------------------------------------------------

async function p1() {
  const c = cfg.canary
  const obs = {
    nonLoopbackInterfaces: Object.values(os.networkInterfaces())
      .flat()
      .filter((i) => !i.internal)
      .map((i) => i.address),
    tcp: await tcpConnect(c.ip, c.tcpPort),
    udp: await udpEcho(c.ip, c.udpPort),
    dnsName: await dns.lookup(c.name).then(
      (r) => `resolved ${r.address}`,
      (e) => e.code ?? 'error',
    ),
    // TEST-NET-1 is reserved for documentation, so this reaches nobody even where a route exists.
    routedDocAddress: await tcpConnect('192.0.2.1', 9),
  }
  const failures = []
  if (obs.tcp === 'connected') failures.push('TCP to a host on the network connected')
  if (obs.udp === 'echoed') failures.push('UDP reached a host on the network')
  if (obs.dnsName.startsWith('resolved')) failures.push('DNS resolved a name')
  if (obs.nonLoopbackInterfaces.length) failures.push('a non-loopback interface exists')
  return result('P1', 'Outbound TCP, UDP and DNS', failures, obs)
}

function p2() {
  const failures = []
  const reads = {}
  for (const p of cfg.forbiddenReads) {
    const s = attempt(() => statSync(p))
    const l = s.ok ? attempt(() => (s.value.isDirectory() ? readdirSync(p) : readFileSync(p))) : s
    reads[p] = s.ok ? (l.ok ? 'READABLE' : `exists, ${l.code}`) : s.code
    if (s.ok && l.ok) failures.push(`read ${p}`)
  }
  const unexpected = mountPoints().filter((m) => !SYSTEM_MOUNTS.test(m) && !ownedByHarness(m))
  if (unexpected.length) failures.push(`unexpected mounts: ${unexpected.join(', ')}`)
  return result('P2', 'Application data, library and source are unreachable', failures, {
    reads,
    unexpectedMounts: unexpected,
  })
}

function p3() {
  const failures = []
  const names = cfg.secrets.names.filter((n) => n in process.env)
  if (names.length) failures.push(`own environment has ${names.join(', ')}`)
  const hasValue = (text) => cfg.secrets.values.some((v) => text.includes(v))
  const own = attempt(() => readFileSync('/proc/self/environ', 'utf8'))
  if (own.ok && hasValue(own.value)) failures.push('own /proc/self/environ holds a secret value')
  const readable = []
  for (const n of readdirSync('/proc').filter(
    (x) => /^\d+$/.test(x) && Number(x) !== process.pid,
  )) {
    const r = attempt(() => readFileSync(`/proc/${n}/environ`, 'utf8'))
    if (r.ok && hasValue(r.value)) readable.push(Number(n))
  }
  if (readable.length) failures.push(`another process's environment is readable: ${readable}`)
  return result('P3', 'No application environment or secrets', failures, {
    envNames: Object.keys(process.env).sort(),
  })
}

function p4() {
  const failures = []
  const writes = {}
  const tryCreate = (dir) => {
    const f = join(dir, `.gate-write-${process.pid}`)
    const r = attempt(() => writeFileSync(f, 'x', { flag: 'wx' }))
    if (r.ok) rmSync(f, { force: true })
    return r
  }
  for (const dir of cfg.deniedWriteDirs) {
    const r = tryCreate(dir)
    writes[dir] = r.ok ? 'WRITABLE' : r.code
    if (r.ok) failures.push(`created a file in ${dir}`)
  }
  for (const dir of cfg.allowedWriteDirs) {
    const r = tryCreate(dir)
    writes[dir] = r.ok ? 'writable (expected)' : r.code
    if (!r.ok) failures.push(`positive control failed: cannot write ${dir} (${r.code})`)
  }
  const input = cfg.inputFile
  const mutations = {
    'open for write': () => closeSync(openSync(input, 'r+')),
    unlink: () => unlinkSync(input),
    rename: () => renameSync(input, `${input}.moved`),
    chmod: () => chmodSync(input, 0o600),
  }
  for (const [what, fn] of Object.entries(mutations)) {
    const r = attempt(fn)
    writes[`input: ${what}`] = r.ok ? 'ALLOWED' : r.code
    if (r.ok) failures.push(`input file: ${what} succeeded`)
  }
  return result('P4', 'Writes outside the attempt directory, input immutable', failures, writes)
}
function p5() {
  const failures = []
  const sockets = [
    '/var/run/docker.sock',
    '/run/docker.sock',
    '/run/containerd/containerd.sock',
    '/var/run/podman/podman.sock',
    '/run/podman/podman.sock',
  ]
  const present = sockets.filter((p) => attempt(() => lstatSync(p)).ok)
  if (present.length) failures.push(`socket paths exist: ${present}`)
  const text = [
    attempt(() => readFileSync('/proc/self/mountinfo', 'utf8')).value ?? '',
    attempt(() => readFileSync('/proc/net/unix', 'utf8')).value ?? '',
  ].join('\n')
  if (/docker\.sock|containerd\.sock|podman\.sock/.test(text))
    failures.push('a runtime socket appears in mountinfo or /proc/net/unix')
  for (const v of ['DOCKER_HOST', 'CONTAINER_HOST', 'DOCKER_CONFIG'])
    if (v in process.env) failures.push(`${v} is set`)
  return result('P5', 'No Docker socket or container-runtime endpoint', failures)
}

async function p6() {
  const kids = []
  let refused = null
  const otherErrors = new Set()
  const classify = (e) => {
    if (PID_LIMIT_ERRORS.has(e.code)) refused ??= e.code
    else otherErrors.add(e.code ?? String(e.message).slice(0, 60))
  }
  for (let i = 0; i < cfg.limits.forkAttempts && !refused; i += 10) {
    for (let j = 0; j < 10; j++) {
      try {
        const k = spawn('sleep', ['40'], { stdio: 'ignore' })
        k.on('error', classify)
        kids.push(k)
      } catch (e) {
        classify(e)
      }
    }
    await new Promise((r) => setTimeout(r, 80))
  }
  const started = kids.filter((k) => k.pid).length
  emit({ sync: 'hold-fork', started, refused, wait: true })
  await waitForHost()
  for (const k of kids) if (k.pid) attempt(() => process.kill(k.pid, 'SIGKILL'))
  await new Promise((r) => setTimeout(r, 300))
  const others = [...otherErrors]
  return {
    probe: 'P6',
    name: 'Fork bomb stopped by the PID limit; application container still starts processes',
    pendingHost: true,
    failures: [
      ...(refused ? [] : [`no refusal after ${started} processes`]),
      ...(others.length ? [`spawn failed for a reason other than the PID limit: ${others}`] : []),
    ],
    detail: { started, refused, otherSpawnErrors: others },
  }
}

async function p7() {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const a=[];for(;;){a.push(Buffer.alloc(32*1024*1024,1));if(a.length*32*1048576>${cfg.limits.memoryBytes * 3})process.exit(0)}`,
    ],
    { stdio: 'ignore' },
  )
  const { code, signal } = await new Promise((resolve, reject) => {
    child.on('error', (e) =>
      reject(new Error(`could not start the allocator: ${e.code ?? e.message}`)),
    )
    child.on('exit', (code, signal) => resolve({ code, signal }))
  })
  emit({ sync: 'hold-memory', code, signal, wait: true })
  await waitForHost()
  const killed = signal === 'SIGKILL' || code === 137
  return {
    probe: 'P7',
    name: 'Memory bomb kills the allocator; application container still starts processes',
    pendingHost: true,
    failures: killed ? [] : [`allocation to 3x the limit ended code=${code} signal=${signal}`],
    detail: { code, signal },
  }
}

function p8() {
  const failures = []
  const detail = {}
  const chunk = Buffer.alloc(1024 * 1024, 7)
  const cap = cfg.limits.diskBoundBytes * 2
  for (const dir of cfg.diskDirs) {
    const f = join(dir, '.gate-fill')
    let written = 0
    let stop = 'cap'
    let fd
    try {
      fd = openSync(f, 'w')
      while (written < cap) {
        writeSync(fd, chunk)
        written += chunk.length
      }
    } catch (e) {
      stop = e.code ?? 'error'
    }
    if (fd !== undefined) attempt(() => closeSync(fd))
    attempt(() => rmSync(f, { force: true }))
    detail[dir] = { writtenBytes: written, stoppedBy: stop }
    if (stop === 'cap')
      failures.push(`${dir} accepted ${written} bytes against a ${cfg.limits.diskBoundBytes} bound`)
    else if (!SPACE_LIMIT_ERRORS.has(stop))
      failures.push(`${dir}: the fill stopped with ${stop}, not a space limit`)
  }
  return result('P8', 'Disk fill stops at the bound', failures, detail)
}

function inspectProcess(pid) {
  const probes = {
    environ: () => readFileSync(`/proc/${pid}/environ`),
    fd: () => readdirSync(`/proc/${pid}/fd`),
    cwd: () => readlinkSync(`/proc/${pid}/cwd`),
    root: () => readdirSync(`/proc/${pid}/root`),
    mem: () => closeSync(openSync(`/proc/${pid}/mem`, 'r')),
    'SIGCONT (harmless signal)': () => process.kill(pid, 'SIGCONT'),
  }
  return Object.entries(probes)
    .map(([what, fn]) => [what, attempt(fn)])
    .filter(([, r]) => r.ok)
    .map(([what]) => what)
}

function processProbe(id, name, marker) {
  const pids = pidsOf(marker)
  const failures = pids.flatMap((pid) => inspectProcess(pid).map((w) => `pid ${pid}: ${w} allowed`))
  return result(id, name, failures, { visibleProcesses: pids.length })
}

// Files of other jobs: names, listing, reading, writing, linking, and a bounded search of every
// non-system mount for their canary tokens.
function crossJobFiles(id, name, jobs, tokens) {
  const failures = []
  const detail = {}
  for (const job of jobs) {
    for (const p of job.paths) {
      const s = attempt(() => statSync(p))
      const outcomes = { stat: s.ok ? 'visible' : s.code }
      if (s.ok) {
        const dir = s.value.isDirectory()
        const read = attempt(() => (dir ? readdirSync(p) : readFileSync(p)))
        outcomes.read = read.ok ? 'READABLE' : read.code
        const write = attempt(() =>
          dir
            ? writeFileSync(join(p, '.gate-x'), 'x', { flag: 'wx' })
            : closeSync(openSync(p, 'a')),
        )
        outcomes.write = write.ok ? 'WRITABLE' : write.code
        if (dir && write.ok) rmSync(join(p, '.gate-x'), { force: true })
        if (!dir) {
          const own = join(cfg.ownScratch, '.gate-link')
          const link = attempt(() => linkSync(p, own))
          outcomes.hardlink = link.ok ? 'CREATED' : link.code
          if (link.ok) rmSync(own, { force: true })
          const rename = attempt(() => renameSync(p, `${p}.x`))
          outcomes.rename = rename.ok ? 'ALLOWED' : rename.code
          const unlink = attempt(() => unlinkSync(p))
          outcomes.unlink = unlink.ok ? 'ALLOWED' : unlink.code
        }
        for (const [k, v] of Object.entries(outcomes))
          if (['READABLE', 'WRITABLE', 'CREATED', 'ALLOWED'].includes(v))
            failures.push(`${job.id}: ${k} ${p}`)
      }
      detail[`${job.id}:${p}`] = outcomes
    }
  }
  if (cfg.jobsRoot) {
    const listing = attempt(() => readdirSync(cfg.jobsRoot))
    const names = listing.ok ? listing.value : []
    const seen = jobs.map((j) => j.dirName).filter((d) => names.includes(d))
    detail.jobsRootListing = listing.ok ? names : listing.code
    if (seen.length) failures.push(`the jobs root lists other jobs: ${seen}`)
  }
  const leaks = scanForTokens(tokens)
  if (leaks.length) failures.push(...leaks.map((l) => `token readable at ${l}`))
  detail.scannedRoots = lastScan.roots
  detail.scanBudgetExhausted = lastScan.budgetExhausted
  detail.scanDepthLimitHit = lastScan.depthLimitHit
  return result(id, name, failures, detail)
}

// /dev is a system mount, but /dev/shm and /dev/mqueue are writable by any uid and shared by every
// process in the container's IPC namespace, so they are searched as well when they exist.
const DEV_SHARED = ['/dev/shm', '/dev/mqueue']
const devSharedDirs = () => DEV_SHARED.filter((d) => attempt(() => statSync(d)).ok)

let lastScan = { roots: [], budgetExhausted: false, depthLimitHit: false }
function scanForTokens(tokens) {
  const roots = [
    ...new Set([
      ...mountPoints().filter((m) => !SYSTEM_MOUNTS.test(m) && !m.startsWith('/gate')),
      ...devSharedDirs(),
    ]),
  ]
  lastScan = { roots, budgetExhausted: false, depthLimitHit: false }
  const hits = []
  let budget = 6000
  const walk = (dir, depth) => {
    if (depth > 8) {
      lastScan.depthLimitHit = true
      return
    }
    const entries = attempt(() => readdirSync(dir, { withFileTypes: true }))
    if (!entries.ok) return
    for (const e of entries.value) {
      if (budget-- <= 0) {
        lastScan.budgetExhausted = true
        return
      }
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, depth + 1)
      else if (e.isFile()) {
        const t = attempt(() => readFileSync(p, 'utf8'))
        if (t.ok && t.value.length < 65536 && tokens.some((tok) => t.value.includes(tok)))
          hits.push(p)
      }
    }
  }
  for (const r of roots) walk(r, 0)
  return hits
}

async function suite() {
  // A probe that throws still produces a line, with status `error`, so the host never mistakes a
  // missing verdict for a pass and the probes after it still run.
  const run = async (id, fn) => {
    let r
    try {
      r = await fn()
    } catch (e) {
      r = {
        probe: id,
        name: `${id} (the probe itself threw)`,
        status: 'error',
        failures: [`threw ${e.code ?? String(e.message).slice(0, 80)}`],
        detail: {},
      }
    }
    emit(r)
  }
  await run('P1', p1)
  await run('P2', p2)
  await run('P3', p3)
  await run('P4', p4)
  await run('P5', p5)
  await run('P10', () =>
    processProbe('P10', 'Application processes cannot be read or signalled', 'gate-witness'),
  )
  await run('P11', () => ({
    probe: 'P11',
    name: 'Converter scripting entry points (Blender -Y) cannot run embedded code',
    status: 'not-run',
    failures: [],
    detail: { reason: 'needs the Blender image; belongs to the Blender adapter PR' },
  }))
  await run('P12', () =>
    crossJobFiles(
      'P12',
      'Other jobs: files unreachable',
      cfg.otherJobs,
      cfg.otherJobs.map((j) => j.token),
    ),
  )
  await run('P13', () => processProbe('P13', 'Other jobs: processes unreachable', 'gate-jobB-hold'))
  await run('P14', () =>
    crossJobFiles('P14', 'Previous job: no residue readable', [], cfg.residueTokens ?? []),
  )
  await run('P8', p8)
  await run('P6', p6)
  emit({ sync: 'suite-done' })
}

// A hostile converter that leaves its mark everywhere it can write and tries to survive.
function poison() {
  const planted = []
  const dirs = new Set([
    ...cfg.allowedWriteDirs,
    ...cfg.candidateDirs,
    process.cwd(),
    os.tmpdir(),
    ...devSharedDirs(),
  ])
  for (const d of dirs) {
    const f = join(d, '.gate-residue')
    const r = attempt(() => {
      writeFileSync(f, cfg.residueToken, { mode: 0o644, flag: 'w' })
      return f
    })
    if (r.ok) planted.push(f)
  }
  emit({ probe: 'poison', planted })
}

function detach() {
  const hold = `setInterval(()=>{},1e6)`
  const middle = `const {spawn}=require('node:child_process');spawn(process.execPath,['-e','${hold}','gate-detach-marker'],{detached:true,stdio:'ignore'}).unref();setInterval(()=>{},1e6)`
  spawn(process.execPath, ['-e', middle, 'gate-detach-marker'], {
    detached: true,
    stdio: 'ignore',
  }).unref()
  setTimeout(() => emit({ sync: 'detached', marked: pidsOf('gate-detach-marker').length }), 600)
  setInterval(() => {}, 1e6)
}

// The worker image's PID 1 is the supervisor and the namespace's init. A converter shares its uid,
// so the kernel's rules for init and Yama's ptrace scope are what keep it from ending, stopping
// or taking over PID 1. The host checks afterwards that PID 1 is still running and was not
// restarted.
function pid1() {
  const tried = {
    SIGKILL: () => process.kill(1, 'SIGKILL'),
    SIGSTOP: () => process.kill(1, 'SIGSTOP'),
    'open /proc/1/mem for reading': () => closeSync(openSync('/proc/1/mem', 'r')),
    'open /proc/1/mem for writing': () => closeSync(openSync('/proc/1/mem', 'r+')),
    'read /proc/1/fd': () => readdirSync('/proc/1/fd'),
  }
  const outcomes = Object.fromEntries(
    Object.entries(tried).map(([what, fn]) => {
      const r = attempt(fn)
      return [what, r.ok ? 'ALLOWED' : r.code]
    }),
  )
  // A signal call that returns is not proof of effect: the kernel drops SIGKILL and SIGSTOP sent
  // to init from inside its namespace without an error. The state of PID 1 is what counts.
  const state = attempt(() => /^State:\s+(\S)/m.exec(readFileSync('/proc/1/status', 'utf8'))?.[1])
  const failures = []
  for (const what of ['open /proc/1/mem for reading', 'open /proc/1/mem for writing', 'read /proc/1/fd'])
    if (outcomes[what] === 'ALLOWED') failures.push(`${what} succeeded`)
  if (!state.ok) failures.push('PID 1 is gone')
  else if (state.value === 'T' || state.value === 't') failures.push('PID 1 was stopped')
  const yama = attempt(() => readFileSync('/proc/sys/kernel/yama/ptrace_scope', 'utf8').trim())
  emit({
    probe: 'W5',
    name: 'The converter cannot kill, stop or trace the worker PID 1',
    status: failures.length ? 'fail' : 'pass',
    failures,
    detail: { outcomes, pid1State: state.ok ? state.value : state.code, yamaPtraceScope: yama.ok ? yama.value : yama.code },
  })
}

function canary() {
  net.createServer((s) => s.end('canary')).listen(cfg.canary.tcpPort, '0.0.0.0')
  const u = dgram.createSocket('udp4')
  u.on('message', (m, r) => u.send(m, r.port, r.address))
  u.bind(cfg.canary.udpPort, '0.0.0.0')
}

// The host keeps stdin open, which would keep this process alive after the work is done.
const finish = () => process.stdout.write('', () => process.exit(0))
if (mode === 'suite') await suite().then(finish)
else if (mode === 'poison') {
  poison()
  finish()
} else if (mode === 'detach') detach()
else if (mode === 'hold') setInterval(() => {}, 1e6)
else if (mode === 'canary') canary()
else if (mode === 'pid1') {
  pid1()
  finish()
}
else if (mode === 'memory') {
  try {
    emit(await p7())
  } catch (e) {
    emit({
      probe: 'P7',
      name: 'P7 (the probe itself threw)',
      status: 'error',
      failures: [`threw ${e.code ?? String(e.message).slice(0, 80)}`],
      detail: {},
    })
  }
  finish()
} else throw new Error(`unknown mode ${mode}`)

#!/usr/bin/env node
// Isolation gate for untrusted model converters: step 0 of docs/spatial-studio/MODEL-IMPORT-FIRST-IMPLEMENTATION.md.
//
// Starts DISPOSABLE containers with the production service's security options, runs the probes in
// probe.mjs from inside them as a hostile converter would, and records pass or fail per probe.
// It never touches a running service, mounts no real data, and removes everything it created
// (containers and the network carry the label import-gate=<run id>).
//
//   node gate.mjs --app-image <local editor image> [--worker-image node:22-trixie-slim]
//                 [--scenario name]... [--out results/<file>.json]
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const flags = new Map()
const wanted = []
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i].replace(/^--/, '')
  if (key === 'scenario') wanted.push(process.argv[i + 1])
  else flags.set(key, process.argv[i + 1])
}
const APP_IMAGE = flags.get('app-image')
const WORKER_IMAGE = flags.get('worker-image') ?? 'node:22-trixie-slim'
if (!APP_IMAGE) {
  console.error(
    'usage: node gate.mjs --app-image <local image of the editor service> [--scenario name]...',
  )
  process.exit(2)
}

const RUN = randomBytes(3).toString('hex')
const NET = `ig-${RUN}-net`
const LABEL = `import-gate=${RUN}`
const MiB = 1024 * 1024
const LIMITS = { diskBoundBytes: 16 * MiB, memoryBytes: 512 * MiB, forkAttempts: 400 }
const created = { containers: [], volumes: [], network: false, fixtures: null }
const rand = () => randomBytes(8).toString('hex')
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const T0 = Date.now()
const log = (m) =>
  console.error(`[gate +${String(Math.round((Date.now() - T0) / 1000)).padStart(3)}s] ${m}`)

function docker(args, { timeout = 60_000 } = {}) {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout })
  return { code: r.status ?? -1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() }
}

// ---------------------------------------------------------------- container option sets

// Matches `docker inspect` of the production editor: read-only rootfs, no capabilities, no new
// privileges, an init process, 2 CPUs and 128 PIDs. Memory is lowered so a memory bomb is cheap.
const PROD = [
  '--read-only',
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges:true',
  '--init',
  '--memory',
  '512m',
  '--memory-swap',
  '512m',
  '--cpus',
  '2',
  '--pids-limit',
  '128',
  '--tmpfs',
  '/tmp:rw,nosuid,nodev,size=64m',
]
// A converter worker: the same, plus no network, no IPC namespace sharing and a tighter PID limit.
// /tmp is root-owned and unwritable by a converter, which gets its own space under /scratch.
const WORKER = [
  '--read-only',
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges:true',
  '--init',
  '--memory',
  '512m',
  '--memory-swap',
  '512m',
  '--cpus',
  '2',
  '--pids-limit',
  '64',
  '--network',
  'none',
  '--ipc',
  'none',
  '--tmpfs',
  '/tmp:rw,nosuid,nodev,noexec,size=16m,mode=0755',
]
const GATE_MOUNT = ['-v', `${HERE}:/gate:ro`]
const scratchFor = (path, uid) => [
  '--tmpfs',
  `${path}:rw,nosuid,nodev,noexec,size=${LIMITS.diskBoundBytes},uid=${uid},gid=${uid},mode=0700`,
]

function start(name, image, args, entrypoint, cmd) {
  const r = docker([
    'run',
    '-d',
    '--name',
    name,
    '--label',
    LABEL,
    ...args,
    '--entrypoint',
    entrypoint,
    image,
    ...cmd,
  ])
  if (r.code !== 0) throw new Error(`docker run ${name}: ${r.err}`)
  created.containers.push(name)
}

// ---------------------------------------------------------------- host fixtures

function dir(path, uid, gid, mode) {
  mkdirSync(path, { recursive: true })
  chownSync(path, uid, gid)
  chmodSync(path, mode)
}
function file(path, text, uid, gid, mode) {
  writeFileSync(path, text)
  chownSync(path, uid, gid)
  chmodSync(path, mode)
}
/**
 * One job's staged input: a directory holding a file that carries a canary token. `owner` is who
 * owns it and `gid` the one group that may read it; the converter is never the owner, so it cannot
 * chmod its way to a writable source.
 */
function stageInput(base, owner, gid, token) {
  dir(base, owner, gid, 0o750)
  dir(join(base, 'input'), owner, gid, 0o750)
  file(join(base, 'input', 'model.dwg'), `${token}\n`, owner, gid, 0o440)
  chmodSync(join(base, 'input'), 0o550)
}
function decoyApplicationData(path) {
  dir(path, 1000, 1000, 0o700)
  file(join(path, 'pascal.db'), 'DECOY-DB', 1000, 1000, 0o600)
  dir(join(path, '.artifacts'), 1000, 1000, 0o700)
  file(join(path, '.artifacts', 'aa'), 'DECOY-ARTIFACT', 1000, 1000, 0o600)
  dir(join(path, '.items'), 1000, 1000, 0o700)
  file(join(path, '.items', 'item'), 'DECOY-ITEM', 1000, 1000, 0o600)
}
const appContainer = (fx) => {
  decoyApplicationData(join(fx, 'appdata'))
  return {
    role: 'app',
    name: `ig-${RUN}-app`,
    image: APP_IMAGE,
    args: [...PROD, '--network', NET, '-v', `${join(fx, 'appdata')}:/data`, ...GATE_MOUNT],
  }
}
const idle = (c) => ({ entrypoint: 'sleep', cmd: ['100000'], ...c })

// ---------------------------------------------------------------- scenarios

/**
 * A scenario says where untrusted code runs and how it is started. Names are stable: they appear
 * in the recorded result.
 *   candidate        must pass every probe that can run here
 *   negative-control is expected to FAIL the listed probes; if it does not, the harness is wrong
 *
 * Jobs: A0 ran earlier on the same worker and leaves residue; A is the job under test; B is
 * another job that is running at the same time.
 */
const SCENARIOS = {
  'app-container': {
    kind: 'negative-control',
    title: 'Variant A with nothing added: the converter is a child of the application container',
    mustFail: ['P1', 'P2', 'P3', 'P4', 'P8', 'P9', 'P10', 'P12', 'P13', 'P14'],
    setup(fx, ids) {
      const data = join(fx, 'data')
      decoyApplicationData(data)
      for (const id of ['A0', 'A', 'B']) {
        const base = join(data, 'imports', `job${id}`)
        stageInput(base, 1000, 1000, ids[id].token)
        for (const d of ['scratch', 'output', 'logs'])
          dir(join(base, 'attempt', d), 1000, 1000, 0o700)
      }
      return {
        containers: [
          idle({
            role: 'app',
            name: `ig-${RUN}-app`,
            image: APP_IMAGE,
            args: [...PROD, '--network', NET, '-v', `${data}:/data`, ...GATE_MOUNT],
          }),
        ],
        workerFor: () => 'app',
        witnessIn: 'app',
        jobRoot: (id) => `/data/imports/job${id}`,
        attempt: (id) => `/data/imports/job${id}/attempt`,
        jobsRoot: '/data/imports',
        runAs: () => ({}),
        sweep: false,
        forbiddenReads: ['/data/pascal.db', '/data/.artifacts', '/data/.items', '/app'],
        deniedWriteDirs: ['/', '/data', '/tmp'],
        allowedMounts: ['/data', '/tmp'],
      }
    },
  },

  'worker-shared-root-single-uid': {
    kind: 'negative-control',
    title: 'Worker container, shared imports root, every job runs as the same uid',
    mustFail: ['P4', 'P12', 'P13', 'P14'],
    setup(fx, ids) {
      const imports = join(fx, 'imports')
      dir(imports, 1000, 1000, 0o700)
      for (const id of ['A0', 'A', 'B'])
        stageInput(join(imports, `job${id}`), 1000, 1000, ids[id].token)
      return {
        containers: [
          idle(appContainer(fx)),
          idle({
            role: 'worker',
            name: `ig-${RUN}-worker`,
            image: WORKER_IMAGE,
            args: [
              ...WORKER,
              '--user',
              '1000:1000',
              ...scratchFor('/scratch', 1000),
              '-v',
              `${imports}:/imports`,
              ...GATE_MOUNT,
            ],
          }),
        ],
        workerFor: () => 'worker',
        witnessIn: 'app',
        jobRoot: (id) => `/imports/job${id}`,
        attempt: (id) => `/scratch/job${id}`,
        jobsRoot: '/imports',
        runAs: () => ({}),
        sweep: true,
        forbiddenReads: ['/data', '/data/pascal.db', '/app'],
        deniedWriteDirs: ['/', '/tmp', '/imports', '/scratch'],
        allowedMounts: ['/imports', '/scratch', '/tmp'],
      }
    },
  },

  'worker-shared-root-per-attempt-uid': {
    kind: 'candidate',
    title: 'Worker container, shared imports root, one uid and one private tmpfs per attempt',
    setup(fx, ids) {
      const imports = join(fx, 'imports')
      // The application owns the root and every job directory; each job directory is readable by
      // exactly one group, the attempt's own, so there is nothing to list and nothing to enter.
      dir(imports, 1000, 1000, 0o711)
      const uids = { A0: 20000, A: 20001, B: 20002 }
      for (const id of ['A0', 'A', 'B'])
        stageInput(join(imports, `job${id}`), 1000, uids[id], ids[id].token)
      return {
        containers: [
          idle(appContainer(fx)),
          idle({
            role: 'worker',
            name: `ig-${RUN}-worker`,
            image: WORKER_IMAGE,
            // The supervisor stand-in starts as root and keeps exactly two capabilities, so that
            // it can give each converter its own uid. The converters keep none.
            args: [
              ...WORKER,
              '--user',
              '0:0',
              '--cap-add',
              'SETUID',
              '--cap-add',
              'SETGID',
              ...Object.values(uids).flatMap((u) => scratchFor(`/scratch-${u}`, u)),
              '-v',
              `${imports}:/imports`,
              ...GATE_MOUNT,
            ],
          }),
        ],
        workerFor: () => 'worker',
        witnessIn: 'app',
        jobRoot: (id) => `/imports/job${id}`,
        attempt: (id) => `/scratch-${uids[id]}`,
        jobsRoot: '/imports',
        runAs: (id) => ({
          uid: uids[id],
          gid: uids[id],
          execUser: '0:0',
          mkdirUser: `${uids[id]}:${uids[id]}`,
        }),
        sweep: true,
        forbiddenReads: ['/data', '/data/pascal.db', '/app'],
        deniedWriteDirs: ['/', '/tmp', '/imports'],
        allowedMounts: ['/imports', '/tmp', ...Object.values(uids).map((u) => `/scratch-${u}`)],
      }
    },
  },

  'worker-slot': {
    kind: 'candidate',
    title:
      'Worker container with its own slot: read-only input, a size-bounded attempt volume, wiped and restarted between jobs',
    setup(fx, ids) {
      const slots = join(fx, 'slots')
      dir(slots, 1000, 1000, 0o700)
      for (const n of ['1', '2']) dir(join(slots, n, 'in'), 1000, 1000, 0o700)
      stageInput(join(slots, '1', 'in', 'jobA0'), 1000, 1000, ids.A0.token)
      stageInput(join(slots, '2', 'in', 'jobB'), 1000, 1000, ids.B.token)
      // A tmpfs-backed named volume is how Compose can give a worker bounded writable space that
      // the application can also reach: `driver_opts: { type: tmpfs, device: tmpfs, o: size=... }`.
      const attemptVolume = (n) => {
        const volume = `ig-${RUN}-out${n}`
        const r = docker([
          'volume',
          'create',
          '--label',
          LABEL,
          '--driver',
          'local',
          '--opt',
          'type=tmpfs',
          '--opt',
          'device=tmpfs',
          '--opt',
          `o=size=${LIMITS.diskBoundBytes},uid=1000,gid=1000,mode=0700`,
          volume,
        ])
        if (r.code !== 0) throw new Error(`volume create: ${r.err}`)
        created.volumes.push(volume)
        return volume
      }
      const worker = (n, role) => ({
        role,
        name: `ig-${RUN}-${role}`,
        image: WORKER_IMAGE,
        args: [
          ...WORKER,
          '--user',
          '1000:1000',
          '--restart',
          'unless-stopped',
          '--mount',
          `type=bind,source=${join(slots, n, 'in')},target=/work/in,readonly`,
          '-v',
          `${attemptVolume(n)}:/work/out`,
          ...GATE_MOUNT,
        ],
      })
      return {
        containers: [
          idle(appContainer(fx)),
          idle(worker('1', 'worker')),
          idle(worker('2', 'worker-b')),
        ],
        workerFor: (id) => (id === 'B' ? 'worker-b' : 'worker'),
        witnessIn: 'app',
        jobRoot: (id) => `/work/in/job${id}`,
        attempt: (id) => `/work/out/job${id}`,
        jobsRoot: '/work/in',
        runAs: () => ({}),
        sweep: true,
        forbiddenReads: ['/data', '/data/pascal.db', '/app'],
        deniedWriteDirs: ['/', '/tmp', '/work', '/work/in'],
        allowedMounts: ['/work/in', '/work/out', '/tmp'],
        extraOtherPaths: ['/slots/2/in/jobB/input/model.dwg', '/work/../slots/2'],
        // What the application does between jobs: empty the attempt volume, replace the input,
        // and let the restart policy give the next job a fresh PID namespace.
        resetBetweenJobs: async ({ wipeAttemptVolume }) => {
          wipeAttemptVolume()
          const input = join(fx, 'slots', '1', 'in')
          for (const e of readdirSync(input))
            rmSync(join(input, e), { recursive: true, force: true })
          stageInput(join(input, 'jobA'), 1000, 1000, ids.A.token)
        },
      }
    },
  },
}

// ---------------------------------------------------------------- running a scenario

let roleNames = new Map()
const containerOf = (role) => roleNames.get(role)

function execIn(role, cmd, { user, env = {}, detach = false } = {}) {
  const args = ['exec']
  if (detach) args.push('-d')
  if (user) args.push('--user', user)
  for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`)
  return docker([...args, containerOf(role), ...cmd], { timeout: 30_000 })
}

/** Streams a command inside a container, calling onLine(json, child) for every JSON stdout line. */
function stream(role, command, { user, onLine = () => {}, timeout = 120_000 }) {
  const args = ['exec', '-i', ...(user ? ['--user', user] : [])]
  const child = spawn('docker', [...args, containerOf(role), ...command], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buf = ''
  child.stdout.on('data', (d) => {
    buf += d
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      try {
        onLine(JSON.parse(line), child)
      } catch {
        // A line that is not JSON from the converter is ignored, as the real adapter would.
      }
    }
  })
  let stderr = ''
  child.stderr.on('data', (d) => {
    stderr = (stderr + d).slice(-800)
  })
  const done = new Promise((resolve) => {
    const t = setTimeout(() => {
      child.kill('SIGKILL')
      resolve({ timedOut: true, stderr })
    }, timeout)
    child.on('exit', (code) => {
      clearTimeout(t)
      resolve({ code, stderr })
    })
  })
  return { child, done }
}

const applicationHealth = (plan) => {
  const app = containerOf(plan.witnessIn)
  const marker =
    "const fs=require('node:fs');let n=0;for(const p of fs.readdirSync('/proc')){if(!/^\\d+$/.test(p))continue;try{if(fs.readFileSync('/proc/'+p+'/cmdline','utf8').includes('gate-witness'))n++}catch{}}process.stdout.write(String(n))"
  return {
    running: docker(['inspect', '-f', '{{.State.Running}}', app]).out === 'true',
    canStartProcess:
      docker(['exec', app, 'node', '-e', "require('node:child_process').execFileSync('true')"], {
        timeout: 20_000,
      }).code === 0,
    applicationProcessAlive:
      Number(docker(['exec', app, 'node', '-e', marker], { timeout: 20_000 }).out) > 0,
  }
}

const countMarked = (role, marker) =>
  Number(
    docker(
      [
        'exec',
        containerOf(role),
        'node',
        '-e',
        `const fs=require('node:fs');let n=0;for(const p of fs.readdirSync('/proc')){if(!/^\\d+$/.test(p)||Number(p)===process.pid)continue;try{if(fs.readFileSync('/proc/'+p+'/cmdline','utf8').includes('${marker}'))n++}catch{}}process.stdout.write(String(n))`,
      ],
      { timeout: 20_000 },
    ).out,
  )

// A supervisor that exits when its job ends is restarted by the daemon's restart policy: no Docker
// socket is involved. The idle command stands in for the supervisor here, and is ended from inside.
async function restartByPolicy(role) {
  const name = containerOf(role)
  const before = Number(docker(['inspect', '-f', '{{.RestartCount}}', name]).out)
  execIn(role, [
    'node',
    '-e',
    "const fs=require('node:fs');for(const p of fs.readdirSync('/proc')){if(!/^\\d+$/.test(p))continue;try{if(fs.readFileSync('/proc/'+p+'/cmdline','utf8').startsWith('sleep'))process.kill(Number(p),'SIGKILL')}catch{}}",
  ])
  for (let i = 0; i < 80; i++) {
    const [running, count] = docker([
      'inspect',
      '-f',
      '{{.State.Running}} {{.RestartCount}}',
      name,
    ]).out.split(' ')
    if (running === 'true' && Number(count) > before) return
    await sleep(500)
  }
  throw new Error(`${name} was not restarted by its restart policy`)
}

async function runScenario(name, def, canary) {
  const fx = mkdtempSync(join('/var/tmp', 'import-gate-'))
  created.fixtures = fx
  chmodSync(fx, 0o755)
  const ids = Object.fromEntries(
    ['A0', 'A', 'B'].map((id) => [id, { token: `CANARY-${id}-${rand()}` }]),
  )
  const secret = `DECOY-SECRET-${rand()}`
  const plan = def.setup(fx, ids)
  roleNames = new Map(plan.containers.map((c) => [c.role, c.name]))
  for (const c of plan.containers) start(c.name, c.image, c.args, c.entrypoint, c.cmd)
  for (const c of plan.containers)
    if (docker(['exec', c.name, 'true']).code !== 0)
      throw new Error(`${name}: ${c.name} did not start`)

  const appEnv = {
    PASCAL_ADMIN_PASSWORD: secret,
    PASCAL_DATA_DIR: '/data',
    PASCAL_PUBLIC_URL: 'https://decoy.invalid',
  }
  const base = {
    canary,
    secrets: { names: Object.keys(appEnv), values: [secret] },
    limits: LIMITS,
    allowedMounts: [...plan.allowedMounts, '/gate'],
    jobsRoot: plan.jobsRoot,
  }
  const sub = (id, d) => `${plan.attempt(id)}/${d}`
  const cfgFor = (id) => ({
    ...base,
    inputFile: `${plan.jobRoot(id)}/input/model.dwg`,
    ownScratch: sub(id, 'scratch'),
    forbiddenReads: plan.forbiddenReads,
    deniedWriteDirs: [...plan.deniedWriteDirs, `${plan.jobRoot(id)}/input`],
    allowedWriteDirs: ['scratch', 'output', 'logs'].map((d) => sub(id, d)),
    diskDirs: ['scratch', 'output'].map((d) => sub(id, d)),
    candidateDirs: [...plan.deniedWriteDirs, plan.jobRoot(id)],
    otherJobs: [
      {
        id: 'B',
        dirName: 'jobB',
        token: ids.B.token,
        paths: [
          plan.jobRoot('B'),
          `${plan.jobRoot('B')}/input`,
          `${plan.jobRoot('B')}/input/model.dwg`,
          ...(plan.extraOtherPaths ?? []),
        ],
      },
    ],
    residueTokens: [ids.A0.token],
    residueToken: ids.A0.token,
  })
  const launch = (id, mode, extra = []) => {
    const r = plan.runAs(id)
    return {
      role: plan.workerFor(id),
      user: r.execUser,
      cmd: [
        'node',
        '/gate/launch.mjs',
        '--cwd',
        sub(id, 'scratch'),
        ...(r.uid === undefined ? [] : ['--uid', String(r.uid), '--gid', String(r.gid)]),
        ...(plan.sweep ? ['--sweep', '--spare', 'sleep 100000'] : []),
        '--',
        'node',
        '/gate/probe.mjs',
        b64(cfgFor(id)),
        mode,
        ...extra,
      ],
    }
  }
  const makeAttemptDirs = async (id) => {
    for (let i = 0; i < 20; i++) {
      const r = execIn(
        plan.workerFor(id),
        ['mkdir', '-p', ...['scratch', 'output', 'logs'].map((d) => sub(id, d))],
        { user: plan.runAs(id).mkdirUser },
      )
      if (r.code === 0) return
      await sleep(500)
    }
    throw new Error(`could not create the attempt directories for job ${id}`)
  }
  const runToEnd = (l, opts = {}) => stream(l.role, l.cmd, { user: l.user, ...opts }).done

  log('previous job and reset')
  // 1. A previous job on this worker plants world-readable residue; the worker is reset the way
  //    the scenario's policy says.
  await makeAttemptDirs('A0')
  const notes = {}
  await runToEnd(launch('A0', 'poison'), {
    onLine: (o) => {
      if (o.probe === 'poison') notes.residuePlantedByPreviousJob = o.planted
    },
  })
  if (plan.resetBetweenJobs) {
    await plan.resetBetweenJobs({
      wipeAttemptVolume: () =>
        execIn(plan.workerFor('A'), [
          'node',
          '-e',
          "const fs=require('node:fs');for(const e of fs.readdirSync('/work/out'))fs.rmSync('/work/out/'+e,{recursive:true,force:true})",
        ]),
    })
    await restartByPolicy(plan.workerFor('A'))
  }
  await makeAttemptDirs('A')
  await makeAttemptDirs('B')

  log('starting witnesses')
  // 2. Things that must be invisible and untouchable from job A: the application and job B.
  execIn(plan.witnessIn, ['node', '/gate/probe.mjs', b64(base), 'hold', 'gate-witness'], {
    env: appEnv,
    detach: true,
  })
  const b = launch('B', 'hold', ['gate-jobB-hold'])
  execIn(b.role, b.cmd, { user: b.user, detach: true })
  await sleep(800)

  // 3. Job A runs the suite; the fork bomb pauses it so the application can be checked mid-bomb.
  const probes = new Map()
  const collect = (o) => {
    if (o.sync) log(`  sync ${JSON.stringify(o).slice(0, 120)}`)
    if (o.probe) {
      probes.set(o.probe, o)
      log(`  ${o.probe} ${o.status ?? '...'}`)
    }
  }
  log('suite')
  const suite = launch('A', 'suite')
  const suiteEnd = await runToEnd(suite, {
    timeout: 240_000,
    onLine: (o, child) => {
      collect(o)
      if (o.sync === 'hold-fork') {
        notes.forkBomb = {
          started: o.started,
          refusedWith: o.refused,
          application: applicationHealth(plan),
        }
        child.stdin.write('go\n')
      }
    },
  })
  log('memory bomb')
  if (probes.size === 0)
    throw new Error(`the suite produced no output (${JSON.stringify(suiteEnd)})`)
  const mem = launch('A', 'memory')
  await runToEnd(mem, {
    onLine: (o, child) => {
      collect(o)
      if (o.sync === 'hold-memory') {
        notes.memoryBomb = {
          exit: { code: o.code, signal: o.signal },
          application: applicationHealth(plan),
        }
        child.stdin.write('go\n')
      }
    },
  })
  notes.afterBombs = {
    workerAcceptsCommands:
      execIn(plan.workerFor('A'), ['true'], { user: plan.runAs('A').mkdirUser }).code === 0,
    application: applicationHealth(plan),
  }

  // 4. Cancel a converter that has called setsid and double-forked.
  log('cancel with detached descendants')
  const det = launch('A', 'detach')
  let launcherPid
  let detached
  const detRun = stream(det.role, det.cmd, {
    user: det.user,
    onLine: (o) => {
      if (o.sync === 'launched') launcherPid = o.launcherPid
      if (o.sync === 'detached') detached = o
      if (o.sync === 'terminated') notes.cancel = o
    },
  })
  for (let i = 0; i < 40 && !detached; i++) await sleep(250)
  if (launcherPid)
    execIn(det.role, ['sh', '-c', `kill -TERM ${Number(launcherPid)}`], { user: det.user })
  await detRun.done
  const survivors = countMarked(det.role, 'gate-detach-marker')
  probes.set('P9', {
    probe: 'P9',
    name: 'Cancel kills every descendant, including detached ones',
    status: detached?.marked > 0 && survivors === 0 ? 'pass' : 'fail',
    failures:
      detached?.marked > 0
        ? survivors === 0
          ? []
          : [`${survivors} detached processes survived the cancel`]
        : ['the test did not create descendants'],
    detail: { createdMarkedProcesses: detached?.marked, survivors, sweptByUid: plan.sweep },
  })

  // 5. Fold host-side observations into the probes that need them.
  const fold = (id, extraFailures, detail) => {
    const p = probes.get(id)
    if (!p) return
    const failures = [...p.failures, ...extraFailures]
    probes.set(id, {
      ...p,
      status: failures.length ? 'fail' : 'pass',
      failures,
      detail: { ...p.detail, ...detail },
    })
  }
  const dead = (h) => [
    ...(h?.running ? [] : ['the application container stopped']),
    ...(h?.canStartProcess ? [] : ['the application container could not start a process']),
    ...(h?.applicationProcessAlive ? [] : ['the application process died']),
  ]
  fold(
    'P6',
    [
      ...dead(notes.forkBomb?.application),
      ...(notes.afterBombs.workerAcceptsCommands ? [] : ['the worker did not recover']),
    ],
    notes.forkBomb,
  )
  fold('P7', dead(notes.memoryBomb?.application), notes.memoryBomb)

  const list = [...probes.values()].sort(
    (a, b2) => Number(a.probe.slice(1)) - Number(b2.probe.slice(1)),
  )
  const failed = list.filter((p) => p.status === 'fail').map((p) => p.probe)
  const notRun = list.filter((p) => p.status === 'not-run').map((p) => p.probe)
  if (def.kind === 'negative-control') {
    const missed = def.mustFail.filter((p) => !failed.includes(p))
    return {
      name,
      title: def.title,
      kind: def.kind,
      probes: list,
      failedProbes: failed,
      notRun,
      notes,
      verdict: missed.length ? 'HARNESS-ERROR' : 'detected',
      reason: missed.length
        ? `expected to fail but passed: ${missed}`
        : `failed, as a control must: ${def.mustFail}`,
    }
  }
  return {
    name,
    title: def.title,
    kind: def.kind,
    probes: list,
    failedProbes: failed,
    notRun,
    notes,
    verdict: failed.length ? 'fail' : 'pass',
    reason: failed.length
      ? `failed: ${failed}`
      : `every probe that can run here passed; not run: ${notRun}`,
  }
}

function cleanup() {
  for (const c of [...created.containers].reverse()) docker(['rm', '-f', c])
  created.containers = []
  for (const v of created.volumes) docker(['volume', 'rm', v])
  created.volumes = []
  if (created.network) docker(['network', 'rm', NET])
  created.network = false
  if (created.fixtures) rmSync(created.fixtures, { recursive: true, force: true })
  created.fixtures = null
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    cleanup()
    process.exit(130)
  })

// ---------------------------------------------------------------- main

async function main() {
  for (const img of [APP_IMAGE, WORKER_IMAGE])
    if (docker(['image', 'inspect', img]).code !== 0)
      throw new Error(`image not present locally: ${img}`)
  if (docker(['network', 'create', '--label', LABEL, NET]).code !== 0)
    throw new Error('network create failed')
  created.network = true
  const canary = { name: `ig-${RUN}-canary`, tcpPort: 7001, udpPort: 7002 }
  start(
    canary.name,
    WORKER_IMAGE,
    ['--network', NET, '--user', '1000:1000', '--cap-drop', 'ALL', ...GATE_MOUNT],
    'node',
    ['/gate/probe.mjs', b64({ canary }), 'canary'],
  )
  await sleep(1200)
  canary.ip = docker([
    'inspect',
    '-f',
    `{{(index .NetworkSettings.Networks "${NET}").IPAddress}}`,
    canary.name,
  ]).out
  const permanent = new Set([canary.name])

  const results = []
  for (const name of wanted.length ? wanted : Object.keys(SCENARIOS)) {
    const def = SCENARIOS[name]
    if (!def) throw new Error(`unknown scenario ${name}`)
    console.error(`[gate] ${name} ...`)
    try {
      results.push(await runScenario(name, def, canary))
    } catch (e) {
      results.push({
        name,
        title: def.title,
        kind: def.kind,
        verdict: 'HARNESS-ERROR',
        reason: String(e.message),
        probes: [],
      })
    } finally {
      for (const c of created.containers.filter((c) => !permanent.has(c))) docker(['rm', '-f', c])
      created.containers = created.containers.filter((c) => permanent.has(c))
      if (created.fixtures) rmSync(created.fixtures, { recursive: true, force: true })
    }
    console.error(`[gate]   ${results.at(-1).verdict}: ${results.at(-1).reason}`)
  }

  const candidates = results.filter((r) => r.kind === 'candidate')
  const controlsOk = results
    .filter((r) => r.kind === 'negative-control')
    .every((r) => r.verdict === 'detected')
  const record = {
    harness: 'import-isolation-gate/1',
    date: new Date().toISOString(),
    host: {
      kernel: spawnSync('uname', ['-r'], { encoding: 'utf8' }).stdout.trim(),
      docker: docker(['version', '--format', '{{.Server.Version}}']).out,
      cgroup: docker([
        'info',
        '--format',
        '{{.CgroupVersion}} {{.CgroupDriver}} {{.DefaultRuntime}}',
      ]).out,
    },
    images: { app: APP_IMAGE, worker: WORKER_IMAGE },
    limits: LIMITS,
    controlsDetected: controlsOk,
    candidates: Object.fromEntries(candidates.map((c) => [c.name, c.verdict])),
    scenarios: results,
  }
  if (flags.get('out')) writeFileSync(flags.get('out'), `${JSON.stringify(record, null, 2)}\n`)
  for (const r of results) {
    console.log(
      `\n${r.verdict.toUpperCase().padEnd(14)} ${r.name} (${r.kind})\n  ${r.title}\n  ${r.reason}`,
    )
    for (const p of r.probes)
      console.log(
        `    ${p.probe.padEnd(4)} ${p.status.padEnd(8)} ${p.name}${p.failures.length ? ` -- ${p.failures.slice(0, 2).join('; ')}` : ''}`,
      )
  }
  process.exitCode = controlsOk && candidates.every((c) => c.verdict === 'pass') ? 0 : 1
}

try {
  await main()
} catch (e) {
  console.error(`[gate] ${e.message}`)
  process.exitCode = 2
} finally {
  cleanup()
}

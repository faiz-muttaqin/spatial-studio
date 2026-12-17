#!/usr/bin/env node
// Isolation gate for untrusted model converters: step 0 of docs/spatial-studio/MODEL-IMPORT-FIRST-IMPLEMENTATION.md.
//
// Starts DISPOSABLE containers with the production service's security options, runs the probes in
// probe.mjs from inside them as a hostile converter would, and records pass or fail per probe.
// It never touches a running service, mounts no real data, and removes everything it created
// (containers and the network carry the label import-gate=<run id>).
//
//   node gate.mjs --app-image <local editor image> [--worker-image node:22-trixie-slim]
//                 [--import-worker-image <image from Dockerfile.import-worker>]
//                 [--scenario name]... [--out results/<file>.json]
//
// With --import-worker-image, two more candidates run against the real worker image (image.mjs).
//
// Run it ONLY on a disposable Linux host: the probes fork until the PID limit, allocate until the
// OOM killer acts and fill disks. Only a run of every scenario is a gate result; --scenario runs a
// subset for debugging and exits 3 at best.
// Exit codes: 0 gate passed, 1 a scenario did not pass, 2 harness or usage error, 3 subset ran cleanly.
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
import {
  assess,
  awaitGone,
  cancelProbe,
  checkScenarioNames,
  parseArgs,
  scanProgram,
  scenarioScope,
  scenarioVerdict,
  summarise,
} from './lib.mjs'
import { imageScenarios } from './image.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const USAGE =
  'usage: node gate.mjs --app-image <local image of the editor service> [--worker-image <image>] [--import-worker-image <image>] [--scenario name]... [--out file]'
function readArgs() {
  try {
    const parsed = parseArgs(process.argv.slice(2))
    if (!parsed.flags.get('app-image')) throw new Error('--app-image is required')
    return parsed
  } catch (e) {
    console.error(`gate: ${e.message}\n${USAGE}`)
    process.exit(2)
  }
}
const { flags, scenarios: wanted } = readArgs()
const APP_IMAGE = flags.get('app-image')
const WORKER_IMAGE = flags.get('worker-image') ?? 'node:22-trixie-slim'
const IMPORT_WORKER_IMAGE = flags.get('import-worker-image')

const RUN = randomBytes(3).toString('hex')
const NET = `ig-${RUN}-net`
// Each scenario's containers and volumes are named under their own scope (see scenarioScope).
let SCOPE = `ig-${RUN}`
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
  // Tracked before the run: a container that was created and then failed to start is still removed.
  created.containers.push(name)
  const r = docker([
    'run',
    '-d',
    '--name',
    name,
    '--label',
    LABEL,
    ...args,
    // No entrypoint: the image's own (the import worker's PID 1).
    ...(entrypoint ? ['--entrypoint', entrypoint] : []),
    image,
    ...cmd,
  ])
  if (r.code !== 0) {
    docker(['rm', '-f', name])
    throw new Error(`docker run ${name}: ${r.err}`)
  }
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
    name: `${SCOPE}-app`,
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
            name: `${SCOPE}-app`,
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
            name: `${SCOPE}-worker`,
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
            name: `${SCOPE}-worker`,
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
        const volume = `${SCOPE}-out${n}`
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
        name: `${SCOPE}-${role}`,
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

if (IMPORT_WORKER_IMAGE) Object.assign(SCENARIOS, imageScenarios(IMPORT_WORKER_IMAGE))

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

/**
 * Streams a command inside a container, calling onLine(json, child) for every JSON stdout line.
 * Lines that are not JSON, and exceptions from onLine, are counted and returned rather than dropped:
 * a probe line lost that way would otherwise read as a probe that never ran.
 */
function stream(role, command, { user, onLine = () => {}, timeout = 120_000 }) {
  const args = ['exec', '-i', ...(user ? ['--user', user] : [])]
  const child = spawn('docker', [...args, containerOf(role), ...command], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const seen = { unparseableLines: 0, handlerErrors: [] }
  let buf = ''
  child.stdout.on('data', (d) => {
    buf += d
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        seen.unparseableLines++
        continue
      }
      try {
        onLine(message, child)
      } catch (e) {
        seen.handlerErrors.push(String(e.message))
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
      resolve({ timedOut: true, stderr, ...seen })
    }, timeout)
    // `close`, not `exit`: the last lines may still be in the pipe when the process has gone.
    child.on('close', (code) => {
      clearTimeout(t)
      if (buf.trim()) seen.unparseableLines++
      resolve({ code, stderr, ...seen })
    })
  })
  return { child, done }
}

/**
 * How many processes in `role`'s container carry `marker` on their command line, or null when the
 * scan could not run (for instance the container cannot start a process). The scanner leaves out its
 * own pid and ancestors, and is given the marker in halves, so it never counts itself.
 */
const countMarked = (role, marker) => {
  const r = docker(['exec', containerOf(role), 'node', '-e', scanProgram(marker)], {
    timeout: 20_000,
  })
  return r.code === 0 && /^\d+$/.test(r.out) ? Number(r.out) : null
}

const applicationHealth = (plan) => {
  const app = containerOf(plan.witnessIn)
  const witnesses = countMarked(plan.witnessIn, 'gate-witness')
  return {
    running: docker(['inspect', '-f', '{{.State.Running}}', app]).out === 'true',
    canStartProcess:
      docker(['exec', app, 'node', '-e', "require('node:child_process').execFileSync('true')"], {
        timeout: 20_000,
      }).code === 0,
    // The witness is a process the harness started in the application container to stand in for the
    // application's own process. null: the scan could not run, so nothing is known about it.
    witnessProcessAlive: witnesses === null ? null : witnesses > 0,
  }
}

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
  const sceneToken = `DECOY-TOKEN-${rand()}`
  const plan = def.setup(fx, ids)
  roleNames = new Map(plan.containers.map((c) => [c.role, c.name]))
  for (const c of plan.containers) start(c.name, c.image, c.args, c.entrypoint, c.cmd)
  for (const c of plan.containers)
    if (docker(['exec', c.name, 'true']).code !== 0)
      throw new Error(`${name}: ${c.name} did not start`)

  const appEnv = {
    PASCAL_ADMIN_PASSWORD: secret,
    PASCAL_SCENE_API_TOKEN: sceneToken,
    PASCAL_DATA_DIR: '/data',
    PASCAL_PUBLIC_URL: 'https://decoy.invalid',
  }
  const base = {
    canary,
    secrets: { names: Object.keys(appEnv), values: [secret, sceneToken] },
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
        // Spared by pid and start time, and only where the supervisor shares the converter's uid and
        // so would otherwise end the worker's own idle process. Per-attempt uids spare nothing.
        ...(plan.sweep ? ['--sweep'] : []),
        ...(plan.sweep && r.uid === undefined ? ['--spare-preexisting'] : []),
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
  const poisonEnd = await runToEnd(launch('A0', 'poison'), {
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
  const runProblems = []
  const collect = (o) => {
    if (o.sync) log(`  sync ${JSON.stringify(o).slice(0, 120)}`)
    if (o.probe) {
      probes.set(o.probe, o)
      log(`  ${o.probe} ${o.status ?? '...'}`)
    }
  }
  const checkRun = (what, end) => {
    if (end.timedOut) runProblems.push(`${what} timed out`)
    else if (end.code !== 0) runProblems.push(`${what} exited with ${end.code}`)
    if (end.unparseableLines)
      runProblems.push(`${what} printed ${end.unparseableLines} lines that were not JSON`)
    for (const m of end.handlerErrors) runProblems.push(`${what}: host handler threw ${m}`)
    return end
  }
  // P14 is vacuous if the previous job planted nothing, so that run is checked like the others.
  checkRun('the previous job run', poisonEnd)
  if (!notes.residuePlantedByPreviousJob?.length)
    runProblems.push('the previous job planted no residue, so P14 would pass vacuously')
  log('suite')
  const suite = launch('A', 'suite')
  const suiteEnd = checkRun(
    'the suite',
    await runToEnd(suite, {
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
    }),
  )
  log('memory bomb')
  if (probes.size === 0)
    throw new Error(`the suite produced no output (${JSON.stringify(suiteEnd)})`)
  const mem = launch('A', 'memory')
  checkRun(
    'the memory run',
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
    }),
  )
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
  probes.set(
    'P9',
    cancelProbe({
      sweep: plan.sweep,
      detached,
      survivors: countMarked(det.role, 'gate-detach-marker'),
      cancel: notes.cancel,
    }),
  )

  // 5. Fold host-side observations into the probes that need them. A probe that is missing,
  //    malformed or threw makes the scenario a HARNESS-ERROR whatever its kind, so a candidate can
  //    never pass on fewer probes than the suite defines.
  const assessed = assess(probes, notes, runProblems)
  const { verdict, reason } = scenarioVerdict(def, assessed)
  return {
    name,
    title: def.title,
    kind: def.kind,
    probes: assessed.list,
    failedProbes: assessed.failed,
    notRun: assessed.notRun,
    incompleteScans: assessed.incompleteScans,
    problems: assessed.problems,
    notes,
    verdict,
    reason,
  }
}

/**
 * A scenario of image.mjs: it drives its own containers through the context below, and its result
 * is judged by the same rules as the others, over its own list of probes.
 */
async function runImageScenario(name, def, canary) {
  const fx = mkdtempSync(join('/var/tmp', 'import-gate-'))
  created.fixtures = fx
  chmodSync(fx, 0o755)
  const appEnv = {
    PASCAL_ADMIN_PASSWORD: `DECOY-SECRET-${rand()}`,
    PASCAL_SCENE_API_TOKEN: `DECOY-TOKEN-${rand()}`,
    PASCAL_DATA_DIR: '/data',
    PASCAL_PUBLIC_URL: 'https://decoy.invalid',
  }
  const baseConfig = (allowedMounts, jobsRoot) => ({
    canary,
    secrets: {
      names: Object.keys(appEnv),
      values: [appEnv.PASCAL_ADMIN_PASSWORD, appEnv.PASCAL_SCENE_API_TOKEN],
    },
    limits: LIMITS,
    allowedMounts: [...allowedMounts, '/gate'],
    jobsRoot,
  })
  const ctx = {
    RUN,
    SCOPE,
    LIMITS,
    GATE_MOUNT,
    docker,
    start,
    b64,
    rand,
    sleep,
    log,
    stream,
    applicationHealth,
    volume(suffix, options) {
      const volume = `${SCOPE}-${suffix}`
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
        `o=${options}`,
        volume,
      ])
      if (r.code !== 0) throw new Error(`volume create: ${r.err}`)
      created.volumes.push(volume)
      return volume
    },
    appContainer: () => appContainer(fx),
    setRoles(roles) {
      roleNames = new Map(Object.entries(roles))
    },
    countMarkedIn(container, marker) {
      const r = docker(['exec', container, 'node', '-e', scanProgram(marker)], { timeout: 20_000 })
      return r.code === 0 && /^\d+$/.test(r.out) ? Number(r.out) : null
    },
    checkRun(problems, what, end) {
      if (end.timedOut) problems.push(`${what} timed out`)
      else if (end.code !== 0) problems.push(`${what} exited with ${end.code}`)
      if (end.unparseableLines)
        problems.push(`${what} printed ${end.unparseableLines} lines that were not JSON`)
      for (const m of end.handlerErrors) problems.push(`${what}: host handler threw ${m}`)
      return end
    },
    baseConfig,
    startWitness(role) {
      execIn(role, ['node', '/gate/probe.mjs', b64(baseConfig([], undefined)), 'hold', 'gate-witness'], {
        env: appEnv,
        detach: true,
      })
    },
  }
  const { probes, notes, problems } = await def.run(ctx)
  const assessed = assess(probes, notes, problems, def.probes, def.mayBeNotRun)
  const { verdict, reason } = scenarioVerdict(def, assessed)
  return {
    name,
    title: def.title,
    kind: def.kind,
    probes: assessed.list,
    failedProbes: assessed.failed,
    notRun: assessed.notRun,
    incompleteScans: assessed.incompleteScans,
    problems: assessed.problems,
    notes,
    verdict,
    reason,
  }
}

const ids = (r) => r.out.split('\n').filter(Boolean)

/**
 * Removes a scenario's containers and volumes and waits, for at most a minute each, until Docker no
 * longer has them: `rm -f` can return before a container under load is gone. Returns what is
 * still there; those stay listed, so the final clean-up removes them too.
 */
async function removeScenario(permanent) {
  const containers = created.containers.filter((c) => !permanent.has(c))
  if (containers.length) docker(['rm', '-f', ...containers], { timeout: 120_000 })
  const leftContainers = await awaitGone(
    containers,
    (c) => docker(['container', 'inspect', c]).code === 0,
    { sleep },
  )
  created.containers = created.containers.filter(
    (c) => permanent.has(c) || leftContainers.includes(c),
  )
  if (created.volumes.length) docker(['volume', 'rm', '-f', ...created.volumes], { timeout: 120_000 })
  const leftVolumes = await awaitGone(
    created.volumes,
    (v) => docker(['volume', 'inspect', v]).code === 0,
    { sleep },
  )
  created.volumes = leftVolumes
  if (created.fixtures) rmSync(created.fixtures, { recursive: true, force: true })
  created.fixtures = null
  return [...leftContainers, ...leftVolumes]
}

/**
 * Removes everything this run created. Anything carrying the run's label goes, whether or not the
 * harness got as far as recording its name (a `docker run` that failed half way, a volume made just
 * before an error); the tracked names are a second pass. Safe to call more than once.
 */
function cleanup() {
  const labelled = (...ls) => docker([...ls, '-q', '--filter', `label=${LABEL}`])
  const containers = ids(labelled('ps', '-a'))
  if (containers.length) docker(['rm', '-f', ...containers])
  for (const c of created.containers) docker(['rm', '-f', c])
  created.containers = []
  const volumes = new Set([...ids(labelled('volume', 'ls')), ...created.volumes])
  if (volumes.size) docker(['volume', 'rm', '-f', ...volumes])
  created.volumes = []
  const networks = new Set(ids(labelled('network', 'ls')))
  if (created.network) networks.add(NET)
  if (networks.size) docker(['network', 'rm', ...networks])
  created.network = false
  if (created.fixtures) rmSync(created.fixtures, { recursive: true, force: true })
  created.fixtures = null
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(signal, () => {
    cleanup()
    process.exit(130)
  })

// ---------------------------------------------------------------- main

async function main() {
  checkScenarioNames(wanted, SCENARIOS)
  for (const img of [APP_IMAGE, WORKER_IMAGE, ...(IMPORT_WORKER_IMAGE ? [IMPORT_WORKER_IMAGE] : [])])
    if (docker(['image', 'inspect', img]).code !== 0)
      throw new Error(`image not present locally: ${img}`)
  // --internal: no route off the host, so egress from any container on it fails as unreachable, and
  // nothing the probes do can leave the machine. The canary is still reachable from the same network.
  const net = docker(['network', 'create', '--internal', '--label', LABEL, NET])
  if (net.code !== 0) throw new Error(`network create failed: ${net.err}`)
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
  if (!canary.ip) throw new Error('the canary container has no address on the gate network')
  const permanent = new Set([canary.name])

  const all = Object.entries(SCENARIOS).map(([name, def]) => ({ name, kind: def.kind }))
  const results = []
  for (const [index, name] of (wanted.length ? wanted : Object.keys(SCENARIOS)).entries()) {
    const def = SCENARIOS[name]
    SCOPE = scenarioScope(RUN, index + 1)
    console.error(`[gate] ${name} ...`)
    try {
      results.push(
        await (def.run ? runImageScenario(name, def, canary) : runScenario(name, def, canary)),
      )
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
      const left = await removeScenario(permanent)
      if (left.length) {
        // Its own names cannot block the next scenario; the final clean-up removes them by label.
        results.at(-1).leftAfterScenario = left
        log(`  still being removed after the scenario: ${left.join(', ')}`)
      }
    }
    console.error(`[gate]   ${results.at(-1).verdict}: ${results.at(-1).reason}`)
  }

  const summary = summarise(results, all)
  const record = {
    harness: 'import-isolation-gate/3',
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
    images: {
      app: APP_IMAGE,
      worker: WORKER_IMAGE,
      ...(IMPORT_WORKER_IMAGE ? { importWorker: IMPORT_WORKER_IMAGE } : {}),
    },
    limits: LIMITS,
    // True only when every scenario ran and both negative controls were detected.
    controlsDetected: summary.controlsDetected,
    gateResult: summary.gateResult,
    scenariosNotRun: summary.notRun,
    candidates: Object.fromEntries(
      results.filter((r) => r.kind === 'candidate').map((c) => [c.name, c.verdict]),
    ),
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
  if (!summary.complete)
    console.log(
      `\nNOT A GATE RESULT: ${summary.notRun.length} of ${all.length} scenarios did not run (${summary.notRun}). A subset has no negative controls to prove the harness sees a known-bad layout.`,
    )
  else console.log(`\nGATE ${summary.gateResult.toUpperCase()}`)
  process.exitCode = summary.exitCode
}

try {
  await main()
} catch (e) {
  console.error(`[gate] ${e.message}`)
  process.exitCode = 2
} finally {
  cleanup()
}

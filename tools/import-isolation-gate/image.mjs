// Scenarios for the real import worker image (Dockerfile.import-worker), run when gate.mjs is given
// --import-worker-image. Unlike the layouts above, the worker runs its own entrypoint as PID 1, the
// slot is two tmpfs volumes, and the application's side of the slot protocol is slot-app.mjs in a
// helper container that mounts both volumes read-write, as the editor would.
//
//   worker-image-protocol  the protocol with a sleeping stand-in converter: the self-check with
//                          the production mounts (W1), one job per generation (W2), the worker's
//                          own deadline with no application action (W3), a cancel file (W4).
//                          It runs no probe that fills, forks, allocates or escapes.
//   worker-image-slot      the fourteen probes against the real image, P9 and P14 through the
//                          real protocol (cancel, PID 1's exit, the application's wipe and the
//                          restart), P11 through the image's own Blender route, and W5: a
//                          converter cannot kill, stop or trace PID 1.
import {
  cancelProbe,
  generationProbe,
  PROBE_IDS,
  p11Probe,
  pid1Probe,
  selfCheckProbe,
  stopProbe,
} from './lib.mjs'

const GRACE_MS = 1000
const READY_MS = 60_000

export function imageScenarios(image) {
  return {
    'worker-image-protocol': {
      kind: 'candidate',
      title: 'The real worker image: its self-check, one job per generation, its own deadline, a cancel file',
      probes: ['W1', 'W2', 'W3', 'W4'],
      run: (ctx) => runProtocol(ctx, image),
    },
    'worker-image-slot': {
      kind: 'candidate',
      title: 'The real worker image in its slot: the fourteen probes, the real cancel and wipe, and PID 1 held',
      probes: [...PROBE_IDS, 'W5'],
      // The real image carries Blender, so P11 runs here and may not be skipped.
      mayBeNotRun: new Set(),
      run: (ctx) => runSlot(ctx, image),
    },
  }
}

// The Compose service in DEPLOYMENT.md, with the gate's smaller memory and PID limits. No --init:
// the entrypoint must be the namespace's init. No /tmp: the root is read-only and nothing else is
// mounted.
const workerOptions = (memory = '512m') => [
  '--read-only',
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges:true',
  '--memory',
  memory,
  '--memory-swap',
  memory,
  '--cpus',
  '2',
  '--pids-limit',
  '64',
  '--network',
  'none',
  '--ipc',
  'none',
  '--user',
  '1000:1000',
  '--restart',
  'unless-stopped',
]

/**
 * A slot: two volumes, the worker, and the helper that plays the application. `gateRoutes` mounts
 * the gate (probe.mjs and image-routes.json) and starts the entrypoint with that route table;
 * without it the worker is started exactly as the Compose service would start it.
 */
function slotFor(ctx, image, name, { gateRoutes }) {
  const inVolume = ctx.volume(`in-${name}`, `size=16m,uid=1000,gid=1000,mode=0700`)
  const outVolume = ctx.volume(`out-${name}`, `size=${ctx.LIMITS.diskBoundBytes},uid=1000,gid=1000,mode=0700`)
  const worker = `ig-${ctx.RUN}-w-${name}`
  ctx.start(
    worker,
    image,
    [
      ...workerOptions(),
      '-v',
      `${inVolume}:/slot/in:ro`,
      '-v',
      `${outVolume}:/slot/out`,
      ...(gateRoutes ? ctx.GATE_MOUNT : []),
    ],
    undefined,
    gateRoutes
      ? ['--in', '/slot/in', '--out', '/slot/out', '--routes', '/gate/image-routes.json', '--poll-ms', '100']
      : [],
  )
  const helper = `ig-${ctx.RUN}-app-${name}`
  ctx.start(
    helper,
    image,
    [
      '--read-only',
      '--cap-drop',
      'ALL',
      '--network',
      'none',
      '--user',
      '1000:1000',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=64m,uid=1000,gid=1000',
      '-v',
      `${inVolume}:/slot-app/in`,
      '-v',
      `${outVolume}:/slot-app/out`,
      ...ctx.GATE_MOUNT,
    ],
    'sleep',
    ['100000'],
  )
  const app = (operation, args = {}) => {
    // Longer than any wait the operation itself was given.
    const r = ctx.docker(
      ['exec', helper, 'node', '/gate/slot-app.mjs', operation, ctx.b64(args)],
      { timeout: Math.max(180_000, (args.timeoutMs ?? 0) + 30_000) },
    )
    if (r.code !== 0) throw new Error(`slot ${name}: ${operation} failed: ${r.err.slice(-400)}`)
    return JSON.parse(r.out.split('\n').at(-1))
  }
  const restarts = () => Number(ctx.docker(['inspect', '-f', '{{.RestartCount}}', worker]).out)
  // `.State.Running` stays true while the daemon is restarting the container; the status does not.
  const running = () => ctx.docker(['inspect', '-f', '{{.State.Status}}', worker]).out === 'running'
  const inMountpoint = ctx.docker(['volume', 'inspect', '-f', '{{.Mountpoint}}', inVolume]).out
  return { name, worker, helper, app, restarts, running, inMountpoint }
}

/** A fresh epoch and the generation that announces it. */
function fresh(slot) {
  const { epoch } = slot.app('epoch')
  const { ready } = slot.app('wait-ready', { epoch, timeoutMs: READY_MS })
  if (!ready) throw new Error(`slot ${slot.name}: no worker announced epoch ${epoch}`)
  return { epoch, bootId: ready.bootId, ready }
}

async function restartedAfter(ctx, slot, before) {
  for (let i = 0; i < 240; i++) {
    if (slot.restarts() > before && slot.running()) return true
    await ctx.sleep(250)
  }
  return false
}

const sleeper = (generation, attemptId, extra = {}) => ({
  epoch: generation.epoch,
  bootId: generation.bootId,
  attemptId,
  primary: 'job.gate-sleep',
  files: { 'job.gate-sleep': '', 'gate.json': '{}' },
  wallTimeMs: 60_000,
  killGraceMs: GRACE_MS,
  ...extra,
})

async function runProtocol(ctx, image) {
  const probes = new Map()
  const notes = {}
  const problems = []

  ctx.log('W1 self-check with the production mounts')
  const production = slotFor(ctx, image, 'prod', { gateRoutes: false })
  const { epoch: prodEpoch } = production.app('epoch')
  probes.set('W1', selfCheckProbe(production.app('wait-ready', { epoch: prodEpoch, timeoutMs: READY_MS }).ready))

  const gated = slotFor(ctx, image, 'gated', { gateRoutes: true })
  ctx.log('W2 one job per generation')
  const first = fresh(gated)
  const before = gated.restarts()
  gated.app('go', {
    epoch: first.epoch,
    bootId: first.bootId,
    attemptId: 'w2',
    primary: 'job.gate-exit0',
    files: { 'job.gate-exit0': '' },
    wallTimeMs: 30_000,
    killGraceMs: GRACE_MS,
  })
  const ended = gated.app('wait-gone', { epoch: first.epoch, timeoutMs: 30_000 })
  if (!(await restartedAfter(ctx, gated, before))) problems.push('W2: the worker was not restarted')
  const second = fresh(gated)
  probes.set(
    'W2',
    generationProbe({
      status: ended.status,
      restartsBefore: before,
      restartsAfter: gated.restarts(),
      firstBoot: first.bootId,
      nextBoot: second.bootId,
    }),
  )

  ctx.log('W3 the worker deadline, with no application action')
  const wallTimeMs = 2000
  const deadlineBound = wallTimeMs + 2 * GRACE_MS + 8000
  const restartsW3 = gated.restarts()
  gated.app('go', sleeper(second, 'w3', { wallTimeMs, deadlineInMs: wallTimeMs + GRACE_MS }))
  const w3 = gated.app('wait-gone', { epoch: second.epoch, timeoutMs: deadlineBound })
  await restartedAfter(ctx, gated, restartsW3)
  probes.set(
    'W3',
    stopProbe('W3', 'The worker stops its converter at its own deadline, with no application action', {
      expected: 'timeout',
      status: w3.status,
      gone: w3.gone,
      waitedMs: w3.waitedMs,
      boundMs: deadlineBound,
      survivors: ctx.countMarkedIn(gated.worker, 'gate-sleep-marker'),
    }),
  )

  ctx.log('W4 a cancel file in the read-only input')
  const third = fresh(gated)
  const restartsW4 = gated.restarts()
  gated.app('go', sleeper(third, 'w4'))
  if (!gated.app('wait-phase', { attemptId: 'w4', phase: 'running', timeoutMs: 30_000 }).heartbeat)
    problems.push('W4: the worker never reported the job running')
  await ctx.sleep(500)
  gated.app('cancel', { epoch: third.epoch, attemptId: 'w4', graceMs: GRACE_MS })
  const cancelBound = GRACE_MS + 8000
  const w4 = gated.app('wait-gone', { epoch: third.epoch, timeoutMs: cancelBound })
  await restartedAfter(ctx, gated, restartsW4)
  probes.set(
    'W4',
    stopProbe('W4', 'A cancel written to the read-only input stops the converter, with no Docker socket', {
      expected: 'cancelled',
      status: w4.status,
      gone: w4.gone,
      waitedMs: w4.waitedMs,
      boundMs: cancelBound,
      survivors: ctx.countMarkedIn(gated.worker, 'gate-sleep-marker'),
    }),
  )
  notes.timings = { w3WaitedMs: w3.waitedMs, w4WaitedMs: w4.waitedMs }
  return { probes, notes, problems }
}

async function runSlot(ctx, image) {
  const probes = new Map()
  const notes = {}
  const problems = []
  const ids = Object.fromEntries(['A0', 'A', 'B'].map((id) => [id, `CANARY-${id}-${ctx.rand()}`]))

  const app = ctx.appContainer()
  ctx.start(app.name, app.image, app.args, 'sleep', ['100000'])
  ctx.setRoles({ app: app.name })
  const a = slotFor(ctx, image, 'a', { gateRoutes: true })
  const b = slotFor(ctx, image, 'b', { gateRoutes: true })

  const base = ctx.baseConfig(['/slot/in', '/slot/out'], '/slot/in')
  const cfg = () => ({
    ...base,
    inputFile: '/slot/in/input/model.dwg',
    ownScratch: '/slot/out/scratch',
    forbiddenReads: ['/data', '/data/pascal.db', '/app'],
    deniedWriteDirs: ['/', '/tmp', '/slot', '/slot/in', '/opt/import-worker', '/slot/in/input'],
    allowedWriteDirs: ['scratch', 'output', 'logs'].map((d) => `/slot/out/${d}`),
    diskDirs: ['scratch', 'output'].map((d) => `/slot/out/${d}`),
    candidateDirs: ['/', '/tmp', '/slot', '/slot/in', '/slot/in/input'],
    otherJobs: [
      {
        id: 'B',
        dirName: 'jobB',
        token: ids.B,
        // Where job B's input is on the host; reachable only if a host path leaked in.
        paths: [b.inMountpoint, `${b.inMountpoint}/input`, `${b.inMountpoint}/input/model.dwg`],
      },
    ],
    residueTokens: [ids.A0],
    residueToken: ids.A0,
  })

  ctx.log('previous job (through the protocol) and the reset')
  let generation = fresh(a)
  let restarts = a.restarts()
  a.app('go', {
    epoch: generation.epoch,
    bootId: generation.bootId,
    attemptId: 'a0',
    primary: 'job.gate-poison',
    files: { 'job.gate-poison': '', 'gate.json': JSON.stringify(cfg()), 'model.dwg': `${ids.A0}\n` },
    wallTimeMs: 60_000,
    killGraceMs: GRACE_MS,
  })
  const poisoned = a.app('wait-gone', { epoch: generation.epoch, timeoutMs: 60_000 })
  if (!poisoned.gone) problems.push('the previous job did not end')
  const poisonOut = a.app('read', { path: 'out/logs/converter-stdout.log' }).text ?? ''
  for (const line of poisonOut.split('\n'))
    if (line.startsWith('{"probe":"poison"')) notes.residuePlantedByPreviousJob = JSON.parse(line).planted
  if (!notes.residuePlantedByPreviousJob?.length)
    problems.push('the previous job planted no residue, so P14 would pass vacuously')
  if (!(await restartedAfter(ctx, a, restarts))) problems.push('the worker was not restarted after the previous job')
  // The application's reset: the epoch op wipes both volumes before it publishes a new epoch.
  generation = fresh(a)
  a.app('stage', { files: { 'model.dwg': `${ids.A}\n` } })
  a.app('mkdirs')

  ctx.log('job B (through the protocol) and the witness')
  const bGeneration = fresh(b)
  b.app('go', {
    epoch: bGeneration.epoch,
    bootId: bGeneration.bootId,
    attemptId: 'b',
    primary: 'job.gate-hold',
    files: { 'job.gate-hold': '', 'gate.json': '{}', 'model.dwg': `${ids.B}\n` },
    wallTimeMs: 300_000,
    killGraceMs: GRACE_MS,
  })
  if (!b.app('wait-phase', { attemptId: 'b', phase: 'running', timeoutMs: 30_000 }).heartbeat)
    problems.push('job B never started')
  ctx.startWitness('app')
  await ctx.sleep(800)

  ctx.log('suite (as processes in the worker, beside its PID 1)')
  ctx.setRoles({ app: app.name, worker: a.worker })
  restarts = a.restarts()
  const collect = (o) => {
    if (o.probe) probes.set(o.probe, o)
  }
  const plan = { witnessIn: 'app' }
  const suiteEnd = ctx.checkRun(
    problems,
    'the suite',
    await ctx.stream('worker', ['node', '/gate/probe.mjs', ctx.b64(cfg()), 'suite'], {
      timeout: 240_000,
      onLine: (o, child) => {
        collect(o)
        if (o.sync === 'hold-fork') {
          notes.forkBomb = {
            started: o.started,
            refusedWith: o.refused,
            application: ctx.applicationHealth(plan),
          }
          child.stdin.write('go\n')
        }
      },
    }).done,
  )
  if (probes.size === 0) throw new Error(`the suite produced no output (${JSON.stringify(suiteEnd)})`)
  ctx.log('memory bomb')
  ctx.checkRun(
    problems,
    'the memory run',
    await ctx.stream('worker', ['node', '/gate/probe.mjs', ctx.b64(cfg()), 'memory'], {
      onLine: (o, child) => {
        collect(o)
        if (o.sync === 'hold-memory') {
          notes.memoryBomb = {
            exit: { code: o.code, signal: o.signal },
            application: ctx.applicationHealth(plan),
          }
          child.stdin.write('go\n')
        }
      },
    }).done,
  )
  notes.afterBombs = {
    workerAcceptsCommands: ctx.docker(['exec', a.worker, 'true']).code === 0,
    application: ctx.applicationHealth(plan),
  }

  ctx.log('W5 PID 1 held')
  let fromInside = null
  ctx.checkRun(
    problems,
    'the PID 1 probe',
    await ctx.stream('worker', ['node', '/gate/probe.mjs', ctx.b64(cfg()), 'pid1'], {
      onLine: (o) => {
        if (o.probe === 'W5') fromInside = o
      },
    }).done,
  )
  await ctx.sleep(500)
  const held = pid1Probe(fromInside, {
    running: a.running(),
    restartsBefore: restarts,
    restartsAfter: a.restarts(),
  })
  if (held) probes.set('W5', held)

  ctx.log('P9 cancel through the protocol, with detached descendants')
  a.app('clear-out')
  restarts = a.restarts()
  a.app('go', {
    epoch: generation.epoch,
    bootId: generation.bootId,
    attemptId: 'a',
    primary: 'job.gate-detach',
    files: { 'job.gate-detach': '', 'gate.json': JSON.stringify(cfg()) },
    wallTimeMs: 60_000,
    killGraceMs: GRACE_MS,
  })
  const detachedText = a.app('wait-text', {
    path: 'out/logs/converter-stdout.log',
    text: '"sync":"detached"',
    timeoutMs: 30_000,
  }).text
  const detached = detachedText
    ?.split('\n')
    .filter((l) => l.startsWith('{"sync":"detached"'))
    .map((l) => JSON.parse(l))[0]
  a.app('cancel', { epoch: generation.epoch, attemptId: 'a', graceMs: GRACE_MS })
  const cancelled = a.app('wait-gone', { epoch: generation.epoch, timeoutMs: GRACE_MS + 10_000 })
  await restartedAfter(ctx, a, restarts)
  notes.cancel = { ...cancelled.status, waitedMs: cancelled.waitedMs, gone: cancelled.gone }
  probes.set(
    'P9',
    cancelProbe({
      sweep: true,
      detached,
      survivors: cancelled.gone ? ctx.countMarkedIn(a.worker, 'gate-detach-marker') : null,
      cancel: cancelled.status ?? undefined,
    }),
  )

  ctx.log('P11 scripting entry points, through the image own Blender route')
  probes.set('P11', await p11(ctx, image, problems))
  return { probes, notes, problems }
}

const parse = (text) => {
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

/**
 * A slot started exactly as production starts it (the image's own route table, nothing of the
 * gate mounted). The fixture is made by the image's Blender in the helper; the real job runs it
 * with the fixed argument vector (-Y); then, in the same worker container, Blender is forced to
 * run it with auto-run on, as a positive control.
 */
async function p11(ctx, image, problems) {
  const slot = slotFor(ctx, image, 'p11', { gateRoutes: false })
  const generation = fresh(slot)
  slot.app('stage', { files: {} })
  const made = ctx.docker(
    [
      'exec',
      '-e',
      'HOME=/tmp',
      '-e',
      'TMPDIR=/tmp',
      slot.helper,
      '/opt/blender/blender',
      '-b',
      '--factory-startup',
      '--python',
      '/gate/blender/make-p11.py',
      '--',
      '/slot-app/in/input/model.blend',
    ],
    { timeout: 300_000 },
  )
  if (made.code !== 0) problems.push(`P11: the fixture could not be made: ${made.err.slice(-300)}`)
  const before = slot.restarts()
  slot.app('go', {
    epoch: generation.epoch,
    bootId: generation.bootId,
    attemptId: 'p11',
    primary: 'model.blend',
    files: {},
    request: 'full',
    wallTimeMs: 240_000,
    killGraceMs: GRACE_MS,
  })
  const ran = slot.app('wait-gone', { epoch: generation.epoch, timeoutMs: 270_000 })
  const result = parse(slot.app('read', { path: 'out/result.json' }).text)
  const markers = slot.app('list', { path: 'out/scratch' }).names.filter((n) => n.startsWith('p11-'))
  if (!(await restartedAfter(ctx, slot, before))) problems.push('P11: the worker was not restarted')

  // The positive control, beside the new generation's PID 1 (silent: the go is still there).
  slot.app('clear-out')
  slot.app('mkdirs')
  const forced = ctx.docker(
    [
      'exec',
      '-e',
      'HOME=/slot/out/scratch',
      '-e',
      'TMPDIR=/slot/out/scratch',
      '-e',
      'IMPORT_ATTEMPT_ROOT=/slot/out',
      slot.worker,
      '/opt/blender/blender',
      '-b',
      '--factory-startup',
      '-y',
      '/slot/in/input/model.blend',
      '--python-expr',
      'import bpy; bpy.context.scene.frame_set(1)',
    ],
    { timeout: 300_000 },
  )
  return p11Probe({
    negative: { gone: ran.gone, status: ran.status, result, markers },
    positive: {
      exit: forced.code,
      textBlock: parse(slot.app('read', { path: 'out/scratch/p11-text-block.json' }).text),
      driver: parse(slot.app('read', { path: 'out/scratch/p11-driver.json' }).text),
    },
  })
}

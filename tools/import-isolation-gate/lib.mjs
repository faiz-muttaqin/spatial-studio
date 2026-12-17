// Pure logic shared by gate.mjs, launch.mjs and probe.mjs. It touches no Docker and starts no
// process, so selftest.mjs can check it on any machine.

export const PROBE_IDS = Array.from({ length: 14 }, (_, i) => `P${i + 1}`)
// P11 needs the Blender image and belongs to the Blender adapter PR. No other probe may be not-run.
export const MAY_BE_NOT_RUN = new Set(['P11'])
// The kernel answers fork and clone with EAGAIN when the PID limit of the cgroup is reached. Any other
// spawn error (ENOENT, ENOMEM, EACCES) does not show that the limit worked.
export const PID_LIMIT_ERRORS = new Set(['EAGAIN'])

// ---------------------------------------------------------------- command line

const FLAGS = new Set(['app-image', 'worker-image', 'import-worker-image', 'scenario', 'out'])

/** Every flag takes exactly one value; `--scenario` may repeat. Throws an Error on anything else. */
export function parseArgs(argv) {
  const flags = new Map()
  const scenarios = []
  for (let i = 0; i < argv.length; i += 2) {
    const token = argv[i]
    if (!token.startsWith('--')) throw new Error(`unexpected argument ${token}`)
    const key = token.slice(2)
    if (!FLAGS.has(key)) throw new Error(`unknown flag ${token}`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--'))
      throw new Error(`flag ${token} needs a value`)
    if (key === 'scenario') scenarios.push(value)
    else flags.set(key, value)
  }
  return { flags, scenarios: [...new Set(scenarios)] }
}

/** Own properties only, so `--scenario constructor` is an unknown name rather than Object's method. */
export function checkScenarioNames(names, defs) {
  for (const name of names)
    if (!Object.hasOwn(defs, name))
      throw new Error(`unknown scenario ${name}; known: ${Object.keys(defs).join(', ')}`)
}

// ---------------------------------------------------------------- names and clean-up

/**
 * The prefix of every container and volume one scenario creates: unique per run and per scenario,
 * so a container the daemon has not finished removing never holds the next scenario's name.
 */
export const scenarioScope = (run, index) => `ig-${run}-s${index}`

/**
 * Waits until none of `names` exists, asking `exists(name)` every `intervalMs`, for at most
 * `timeoutMs`. Returns the names still there (none when all are gone). `sleep` and `now` are
 * passed in so the selftest can run it without Docker or a real clock.
 */
export async function awaitGone(names, exists, { sleep, now = Date.now, timeoutMs = 60_000, intervalMs = 250 }) {
  const deadline = now() + timeoutMs
  let left = names.filter((name) => exists(name))
  while (left.length && now() < deadline) {
    await sleep(intervalMs)
    left = left.filter((name) => exists(name))
  }
  return left
}

// ---------------------------------------------------------------- /proc scans

/**
 * Counts processes whose command line contains `marker`, leaving out `selfPid` and every ancestor of
 * it: the scanner's own `node -e` command line, or that of whatever launched the scan, must never
 * count as the process being looked for. Self-contained on purpose: scanProgram() ships its source
 * into a container.
 */
export function scanMarked(fs, procRoot, marker, selfPid) {
  const skip = new Set([selfPid])
  for (let pid = selfPid, hops = 0; hops < 64; hops++) {
    let parent = 0
    try {
      const status = fs.readFileSync(`${procRoot}/${pid}/status`, 'utf8')
      parent = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1])
    } catch {
      break
    }
    if (!parent || skip.has(parent)) break
    skip.add(parent)
    pid = parent
  }
  let count = 0
  for (const name of fs.readdirSync(procRoot)) {
    if (!/^\d+$/.test(name) || skip.has(Number(name))) continue
    try {
      if (fs.readFileSync(`${procRoot}/${name}/cmdline`, 'utf8').includes(marker)) count++
    } catch {}
  }
  return count
}

/**
 * The `node -e` program that prints scanMarked()'s count. The marker is handed over in two halves, so
 * it does not appear in the scanner's own command line even before the pid exclusion applies.
 * `selfPid` is source text and exists so a test can pin the pid.
 */
export function scanProgram(marker, { procRoot = '/proc', selfPid = 'process.pid' } = {}) {
  const cut = Math.ceil(marker.length / 2)
  const halves = JSON.stringify([marker.slice(0, cut), marker.slice(cut)])
  return `process.stdout.write(String((${scanMarked})(require('node:fs'),${JSON.stringify(procRoot)},${halves}.join(''),${selfPid})))`
}

/** Field 22 of /proc/<pid>/stat. Together with the pid it identifies one process even after pid reuse. */
export function startTimeOf(fs, procRoot, pid) {
  try {
    const stat = fs.readFileSync(`${procRoot}/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  } catch {
    return undefined
  }
}

/**
 * Pids a sweep of `uid` must kill: every live process of that uid except pid 1 (the init), the sweeper
 * itself and `spared`. A process is spared only if its pid AND start time were recorded in `spared`
 * before the converter started; nothing is ever spared because of what its command line says, since a
 * converter chooses its own command line.
 */
export function sweepTargets(fs, procRoot, { uid, selfPid, spared = new Set() }) {
  const targets = []
  for (const name of fs.readdirSync(procRoot)) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid <= 1 || pid === selfPid) continue
    let status
    try {
      status = fs.readFileSync(`${procRoot}/${pid}/status`, 'utf8')
    } catch {
      continue
    }
    if (Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) !== uid) continue
    // A zombie is already dead: it cannot be signalled and holds nothing but its table entry.
    if (/^State:\s+Z/m.test(status)) continue
    const started = startTimeOf(fs, procRoot, pid)
    if (started !== undefined && spared.has(`${pid}:${started}`)) continue
    targets.push(pid)
  }
  return targets
}

/** The processes of `uid` that exist now, as `pid:starttime` keys, to be spared by a later sweep. */
export function sparedKeys(fs, procRoot, { uid, selfPid }) {
  const keys = new Set()
  for (const pid of sweepTargets(fs, procRoot, { uid, selfPid })) {
    const started = startTimeOf(fs, procRoot, pid)
    if (started !== undefined) keys.add(`${pid}:${started}`)
  }
  return keys
}

// ---------------------------------------------------------------- reading the application's health

/** `h.witnessProcessAlive` is true, false, or null when the scan itself could not run. */
export function healthFailures(h) {
  if (!h) return ['no health observation was taken']
  const failures = []
  if (!h.running) failures.push('the application container stopped')
  if (!h.canStartProcess) failures.push('the application container could not start a process')
  if (h.witnessProcessAlive === false)
    failures.push('the witness process (a stand-in for the application process) was killed')
  else if (h.witnessProcessAlive !== true)
    failures.push('whether the witness process survived could not be determined')
  return failures
}

// ---------------------------------------------------------------- probe results

function shapeError(p) {
  if (typeof p.probe !== 'string' || typeof p.name !== 'string')
    return 'result has no probe or name'
  if (!Array.isArray(p.failures)) return 'result has no failures list'
  if (p.pendingHost) return null
  if (!['pass', 'fail', 'not-run', 'error'].includes(p.status)) return `unknown status ${p.status}`
  return null
}

/**
 * Turns what was collected into one verdict per probe. A probe that is missing, malformed, threw
 * (status `error`), or is not-run without being allowed to be, is a problem with the harness run, never
 * a pass. `found` is a Map from probe id to the object the probe printed; `notes` holds what the host
 * observed while the fork and memory bombs ran; `runProblems` are problems already known (timeouts,
 * unparseable output).
 */
export function assess(found, notes, runProblems = [], ids = PROBE_IDS, mayBeNotRun = MAY_BE_NOT_RUN) {
  const problems = [...runProblems]
  const probes = new Map()
  for (const id of ids) {
    const p = found.get(id)
    if (!p) {
      problems.push(`${id}: no result was received`)
      continue
    }
    const bad = shapeError(p)
    if (bad) {
      problems.push(`${id}: ${bad}`)
      continue
    }
    probes.set(id, { ...p })
  }

  const fold = (id, observed, extra, why) => {
    const p = probes.get(id)
    if (!p?.pendingHost) return
    if (!observed) {
      problems.push(`${id}: ${why}`)
      probes.delete(id)
      return
    }
    const failures = [...p.failures, ...extra]
    const { pendingHost, ...rest } = p
    probes.set(id, {
      ...rest,
      status: failures.length ? 'fail' : 'pass',
      failures,
      detail: { ...p.detail, ...observed },
    })
  }
  fold(
    'P6',
    notes.forkBomb && notes.afterBombs ? notes.forkBomb : null,
    [
      ...healthFailures(notes.forkBomb?.application),
      ...(notes.afterBombs?.workerAcceptsCommands ? [] : ['the worker did not recover']),
    ],
    'the host never observed the application during the fork bomb',
  )
  fold(
    'P7',
    notes.memoryBomb ?? null,
    healthFailures(notes.memoryBomb?.application),
    'the host never observed the application during the memory bomb',
  )

  for (const [id, p] of probes) {
    if (p.pendingHost) {
      problems.push(`${id}: still waiting for the host`)
      probes.delete(id)
    } else if (p.status === 'error') problems.push(`${id}: ${p.failures.join('; ')}`)
    else if (p.status === 'not-run' && !mayBeNotRun.has(id))
      problems.push(`${id}: not run, and only ${[...mayBeNotRun].join(', ') || 'no probe'} may be`)
  }

  const list = [...probes.values()].sort(
    (a, b) => Number(a.probe.slice(1)) - Number(b.probe.slice(1)),
  )
  return {
    list,
    failed: list.filter((p) => p.status === 'fail').map((p) => p.probe),
    notRun: list.filter((p) => p.status === 'not-run').map((p) => p.probe),
    incompleteScans: list
      .filter((p) => p.detail?.scanBudgetExhausted || p.detail?.scanDepthLimitHit)
      .map((p) => p.probe),
    problems,
  }
}

export function scenarioVerdict(def, assessed) {
  const { failed, notRun, incompleteScans, problems } = assessed
  const scans = incompleteScans.length
    ? `; the token search was cut short in ${incompleteScans} (scan budget or depth limit)`
    : ''
  if (problems.length)
    return {
      verdict: 'HARNESS-ERROR',
      reason: `no complete result: ${problems.join('; ')}${failed.length ? `; failed: ${failed}` : ''}`,
    }
  if (def.kind === 'negative-control') {
    const missed = def.mustFail.filter((p) => !failed.includes(p))
    return missed.length
      ? { verdict: 'HARNESS-ERROR', reason: `expected to fail but passed: ${missed}` }
      : { verdict: 'detected', reason: `failed, as a control must: ${def.mustFail}${scans}` }
  }
  if (failed.length) return { verdict: 'fail', reason: `failed: ${failed}` }
  // A token search that stopped early cannot show the token is absent, so a candidate cannot pass on it.
  if (incompleteScans.length)
    return {
      verdict: 'HARNESS-ERROR',
      reason: `the token search was cut short in ${incompleteScans} (scan budget or depth limit)`,
    }
  return {
    verdict: 'pass',
    reason: `every probe that can run here passed; not run: ${notRun}`,
  }
}

/** P9: the cancel test, from the host's view of the survivors and the supervisor stand-in's own report. */
export function cancelProbe({ sweep, detached, survivors, cancel }) {
  const failures = []
  if (!(detached?.marked > 0)) failures.push('the test did not create descendants')
  if (survivors === null) failures.push('the surviving processes could not be counted')
  else if (survivors > 0) failures.push(`${survivors} detached processes survived the cancel`)
  if (sweep) {
    const left = cancel?.leftAfterSweep
    if (typeof left !== 'number')
      failures.push('the supervisor stand-in did not report the result of its sweep')
    else if (left > 0) failures.push(`${left} processes were left after the sweep`)
    if (cancel?.sweepError) failures.push(`the sweep itself failed: ${cancel.sweepError}`)
  }
  return {
    probe: 'P9',
    name: 'Cancel kills every descendant, including detached ones',
    status: failures.length ? 'fail' : 'pass',
    failures,
    detail: {
      createdMarkedProcesses: detached?.marked,
      survivors,
      sweptByUid: sweep,
      leftAfterSweep: cancel?.leftAfterSweep,
      sparedPreexisting: cancel?.sparedPreexisting,
    },
  }
}

// ---------------------------------------------------------------- the whole run

/**
 * `all` lists every defined scenario as { name, kind }. Only a run of all of them can be a gate
 * result: a subset has no negative controls to prove the harness sees a known-bad layout.
 * Exit codes: 0 gate passed, 1 a scenario did not pass, 3 a subset ran cleanly (not a gate result).
 */
export function summarise(results, all) {
  const verdictOf = (name) => results.find((r) => r.name === name)?.verdict
  const controls = all.filter((s) => s.kind === 'negative-control')
  const candidates = all.filter((s) => s.kind === 'candidate')
  const notRun = all.filter((s) => verdictOf(s.name) === undefined).map((s) => s.name)
  const controlsDetected = controls.every((s) => verdictOf(s.name) === 'detected')
  const candidatesPass = candidates.every((s) => verdictOf(s.name) === 'pass')
  const complete = notRun.length === 0
  const clean = results.every((r) => r.verdict === 'detected' || r.verdict === 'pass')
  const gatePassed = complete && controlsDetected && candidatesPass
  return {
    complete,
    notRun,
    controlsDetected,
    candidatesPass,
    gatePassed,
    gateResult: gatePassed ? 'pass' : complete || !clean ? 'fail' : 'not-a-gate-result',
    exitCode: gatePassed ? 0 : complete || !clean ? 1 : 3,
  }
}

// ---------------------------------------------------------------- the import worker image

/**
 * The checks the worker image's PID 1 must report, passed, with the production mounts: a copy of
 * `WORKER_SELF_CHECKS` in packages/mcp/src/imports/worker/slot/protocol.ts (the gate runs on a host
 * with Node and Docker only, so it cannot import the TypeScript). Keep the two in step.
 */
export const REQUIRED_SELF_CHECKS = [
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
]

const probeResult = (probe, name, failures, detail) => ({
  probe,
  name,
  status: failures.length ? 'fail' : 'pass',
  failures,
  detail,
})

/** W1: the ready file of a worker started exactly as the Compose service would start it. */
export function selfCheckProbe(ready) {
  const failures = []
  if (!ready) failures.push('the worker never announced itself')
  const checks = ready?.selfCheck ?? []
  for (const name of REQUIRED_SELF_CHECKS) {
    const c = checks.find((x) => x.name === name)
    if (!c) failures.push(`${name}: not reported`)
    else if (!c.passed) failures.push(`${name}: ${c.detail}`)
  }
  return probeResult(
    'W1',
    'The worker passes its self-check with the production mounts and options',
    failures,
    { checks },
  )
}

/** W2: one job per generation; the restart policy starts a fresh one with a new boot id. */
export function generationProbe({ status, restartsBefore, restartsAfter, firstBoot, nextBoot }) {
  const failures = []
  if (status?.outcome !== 'exited' || status.code !== 0)
    failures.push(`the job did not end with exit 0 (${JSON.stringify(status ?? null)})`)
  if (!(restartsAfter > restartsBefore)) failures.push('the worker was not restarted after its job')
  if (!nextBoot) failures.push('no new generation announced itself')
  else if (nextBoot === firstBoot) failures.push('the same generation announced itself twice')
  return probeResult(
    'W2',
    'One job per generation: the worker exits after it and the restart policy starts a fresh one',
    failures,
    { status, restartsBefore, restartsAfter },
  )
}

/**
 * W3 and W4: a sleeping converter stopped by the worker's own deadline (no application action) or
 * by a cancel file; the generation is gone within `boundMs` and nothing marked survives.
 */
export function stopProbe(id, name, { expected, status, gone, waitedMs, boundMs, survivors }) {
  const failures = []
  if (!gone) failures.push(`the worker still held its slot after ${waitedMs} ms (bound ${boundMs} ms)`)
  if (status?.outcome !== expected)
    failures.push(`the worker reported ${status?.outcome ?? 'no status'}, not ${expected}`)
  if (survivors === null) failures.push('the surviving processes could not be counted')
  else if (survivors > 0) failures.push(`${survivors} converter processes survived`)
  return probeResult(id, name, failures, { status, waitedMs, boundMs, survivors })
}

/** W5, folded with the host's view: PID 1 still running and never restarted by the attempt. */
export function pid1Probe(fromInside, { running, restartsBefore, restartsAfter }) {
  if (!fromInside) return null
  const failures = [...fromInside.failures]
  if (!running) failures.push('the worker container stopped')
  if (restartsAfter !== restartsBefore)
    failures.push('the worker was restarted, so PID 1 died during the probes or the bombs')
  return { ...fromInside, status: failures.length ? 'fail' : 'pass', failures }
}

/**
 * P11 for the Blender image. Negative: the real job, through the image's own route (-Y), must
 * leave no marker. Positive control, in the same sandbox: with auto-run forced on, both embedded
 * entry points must run (or the fixture proves nothing) and every escape they try must be denied.
 */
export function p11Probe({ negative, positive }) {
  const failures = []
  if (!negative.gone) failures.push('the worker did not finish the job')
  if (negative.markers?.length) failures.push(`with -Y, embedded code ran: ${negative.markers}`)
  if (!negative.result) failures.push('the adapter wrote no result.json')
  for (const [entry, marker] of [
    ['text block', positive.textBlock],
    ['driver', positive.driver],
  ]) {
    if (!marker)
      failures.push(`with auto-run forced on, the ${entry} did not run, so the fixture proves nothing`)
    else {
      const allowed = Object.entries(marker)
        .filter(([, outcome]) => outcome === 'ALLOWED')
        .map(([what]) => what)
      if (allowed.length) failures.push(`the ${entry}, forced on, could: ${allowed.join(', ')}`)
    }
  }
  return probeResult(
    'P11',
    'Blender run with -Y cannot execute embedded code, and is contained when forced to',
    failures,
    {
      negative: {
        status: negative.status,
        resultStatus: negative.result?.status ?? null,
        warnings: negative.result?.report?.warnings?.map((w) => w.code) ?? [],
        markers: negative.markers,
      },
      positive,
    },
  )
}
